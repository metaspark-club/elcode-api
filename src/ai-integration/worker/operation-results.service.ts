import { Inject, Injectable } from '@nestjs/common';
import type {
  IngestionGenerateQuestionsOutput,
  Provenance,
  ValidationIssue,
} from '@elcode-org/contracts';
import { InvalidStateTransitionError } from '../../common/errors/persistence.errors.js';
import { APP_CONFIG } from '../../config/config.js';
import type { AppConfig } from '../../config/config.js';
import { DATABASE } from '../../db/db.js';
import type { Db, Transaction } from '../../db/db.js';
import { VisualDraftResultsService } from '../../designs/visual-draft-results.service.js';
import { generateVisualDraft } from '../../designs/visual-draft.rules.js';
import { IngestionProgressService } from '../../ingestion/ingestion-progress.service.js';
import { IngestionRepository } from '../../ingestion/ingestion.repository.js';
import { isProcessingOperation, processingFailure } from '../../ingestion/ingestion.rules.js';
import { detectConflicts } from '../../knowledge/conflict-detection.rules.js';
import { ConflictsService } from '../../knowledge/conflicts.service.js';
import { FollowUpGenerationService } from '../../knowledge/follow-up-generation.service.js';
import { generateQuestions } from '../../knowledge/follow-up-question.rules.js';
import { AiOperationsRepository } from '../ai-operations.repository.js';
import type { AiOperation } from '../ai-operations.repository.js';
import { FreshnessChecker } from '../freshness-checker.js';
import type { Dependency, Json } from '../input-hash.js';
import { OperationDiagnosticsRepository } from '../operation-diagnostics.repository.js';
import { ProposalsRepository } from '../proposals.repository.js';
import { StrategyAiResultsService } from '../../strategy/strategy-ai-results.service.js';
import type { StrategyAiResult } from '../../strategy/strategy-ai-results.service.js';
import { isStrategyAiOperation } from '../../strategy/strategy-ai.rules.js';
import type {
  ConflictResult,
  DesignAiResult,
  IngestionResult,
  RequestRefusal,
  VisualDraftResult,
} from './operation-contract.js';

const invalidResultReason = 'The AI service returned a result that failed validation.';
export const failureReasons = {
  internal: 'The operation could not be completed.',
  timeout: 'The AI service did not finish in time.',
  ai_failed: 'The AI service could not complete this request.',
  invalid_output: invalidResultReason,
  invalid_content: invalidResultReason,
  retries_exhausted: 'The operation could not be completed after several attempts.',
};
/** The worker refused to send the request: its snapshot is gone or the request fails a check. */
export type RefusedRequest = RequestRefusal | 'snapshot_missing';
type Failure =
  | { code: 'internal' | 'timeout' | 'retries_exhausted' }
  | { code: 'internal'; refused: RefusedRequest }
  | { code: 'ai_failed'; details: { code: string; retryable: boolean; needs_input?: string[] } }
  | {
      code: 'invalid_output' | 'invalid_content';
      details: { errors: ValidationIssue[]; output: Json };
    };

@Injectable()
export class OperationResultsService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    private readonly operations: AiOperationsRepository,
    private readonly proposals: ProposalsRepository,
    private readonly diagnostics: OperationDiagnosticsRepository,
    private readonly freshness: FreshnessChecker,
    private readonly ingestion: IngestionRepository,
    private readonly progress: IngestionProgressService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly conflicts: ConflictsService,
    private readonly followUps: FollowUpGenerationService,
    private readonly strategy: StrategyAiResultsService,
    private readonly visuals: VisualDraftResultsService,
  ) {}

  markAnalysing(operation: AiOperation) {
    return this.ingestion.markAnalysing(operation.brandId, operation.id);
  }

  async accept(
    { brandId, id, attempts }: Pick<AiOperation, 'brandId' | 'id' | 'attempts'>,
    dependencies: Dependency[],
    {
      output,
      provenance,
      ingestionResult,
      conflictResult,
      followUpResult,
      strategyResult,
      visualResult,
      designAiResult,
    }: {
      output: Json;
      provenance: Provenance;
      ingestionResult?: IngestionResult;
      conflictResult?: ConflictResult;
      followUpResult?: IngestionGenerateQuestionsOutput;
      strategyResult?: StrategyAiResult;
      visualResult?: VisualDraftResult;
      designAiResult?: DesignAiResult;
    },
  ) {
    try {
      await this.db.transaction(async (tx) => {
        // Source writes lock the file before cancelling the operation. Acquire the same locks in order.
        const ingestionFresh =
          (ingestionResult || conflictResult) &&
          (await this.freshness.isFresh(brandId, dependencies, tx));
        // Strategy answer saves cancel older analysis operations under the same brand lock.
        if (strategyResult) await this.strategy.lock(brandId, tx);
        // Generation, caption saves and draft edits serialize on the same post row.
        const visualRun =
          (visualResult || designAiResult) && (await this.visuals.lock(brandId, id, tx));
        const operation = await this.operations.getForUpdate(brandId, id, tx);
        if (operation?.state === 'cancelled') {
          if (operation.type === ingestionResult?.type && operation.attempts === attempts)
            await this.storeProposal(brandId, id, output, provenance, false, tx);
          return;
        }
        if (
          operation?.state === 'succeeded' &&
          (isProcessingOperation(operation.type) ||
            operation.type === detectConflicts ||
            operation.type === generateQuestions ||
            isStrategyAiOperation(operation.type) ||
            operation.type === generateVisualDraft ||
            designAiResult)
        )
          return;
        if (operation?.state !== 'running' || operation.attempts !== attempts)
          throw new InvalidStateTransitionError();
        if (isProcessingOperation(operation.type)) {
          if (ingestionResult?.type !== operation.type)
            throw new Error('Ingestion result was not validated');
          const pin = dependencies.find(({ record_type }) => record_type === 'source_revision');
          const job =
            ingestionFresh && pin && (await this.ingestion.jobForResult(brandId, id, pin, tx));
          if (job) await this.progress.apply(job, pin, ingestionResult, provenance, tx);
          else {
            await this.storeProposal(brandId, id, output, provenance, false, tx);
            await this.ingestion.finish(
              brandId,
              id,
              processingFailure(operation.type, failureReasons.internal),
              tx,
            );
          }
        } else if (operation.type === detectConflicts) {
          if (!conflictResult) throw new Error('Conflict result was not validated');
          await this.storeProposal(brandId, id, output, provenance, ingestionFresh === true, tx);
          if (ingestionFresh)
            await this.conflicts.applyDetection(
              brandId,
              id,
              conflictResult.input,
              conflictResult.output,
              dependencies,
              tx,
            );
        } else if (operation.type === generateQuestions) {
          if (!followUpResult) throw new Error('Follow-up result was not validated');
          const selected = await this.followUps.accept(brandId, id, followUpResult, tx);
          const available = selected && {
            questions: selected.questions.map((question) => ({ ...question })),
          };
          await this.storeProposal(
            brandId,
            id,
            available ?? output,
            provenance,
            Boolean(available),
            tx,
          );
        } else if (isStrategyAiOperation(operation.type)) {
          if (strategyResult?.type !== operation.type)
            throw new Error('Strategy result was not validated');
          const fresh = await this.strategy.apply(brandId, id, dependencies, strategyResult, tx);
          await this.storeProposal(brandId, id, output, provenance, fresh, tx);
        } else if (operation.type === generateVisualDraft) {
          if (!visualResult || !visualRun) throw new Error('Visual draft result was not validated');
          const issue = await this.visuals.register(visualRun, visualResult, tx);
          if (issue) {
            await this.fail(
              operation,
              { code: 'invalid_content', details: { errors: [issue], output } },
              tx,
            );
            return;
          }
          const fresh = await this.freshness.isFresh(brandId, dependencies, tx);
          const proposal = await this.storeProposal(brandId, id, output, provenance, fresh, tx);
          if (fresh && (await this.visuals.applyFirstDesign(visualRun, visualResult, tx)))
            await this.proposals.transition(brandId, proposal.id, 'available', 'applied', tx);
        } else if (designAiResult && visualRun) {
          const { cutoutSource, generatedAssets } = designAiResult;
          const fresh =
            (await this.freshness.isFresh(brandId, dependencies, tx)) &&
            (!cutoutSource ||
              (await this.visuals.isCutoutSourceCurrent(visualRun, cutoutSource, tx)));
          const issue =
            (!cutoutSource || fresh) &&
            (await this.visuals.registerGenerated(visualRun, generatedAssets, tx));
          if (issue) {
            await this.fail(
              operation,
              { code: 'invalid_content', details: { errors: [issue], output } },
              tx,
            );
            return;
          }
          await this.storeProposal(brandId, id, output, provenance, fresh, tx);
        } else {
          const fresh = await this.freshness.isFresh(brandId, dependencies, tx);
          await this.storeProposal(brandId, id, output, provenance, fresh, tx);
        }
        await this.operations.transition(
          brandId,
          id,
          'running',
          'succeeded',
          { expectedAttempts: attempts },
          tx,
        );
      });
    } catch (error) {
      // The transaction has rolled back: a competing accept already stored the sole proposal.
      if (!isDuplicateProposal(error)) throw error;
    }
  }

  private storeProposal(
    brandId: string,
    operationId: string,
    output: Json,
    provenance: Provenance,
    fresh: boolean,
    tx: Transaction,
  ) {
    return this.proposals.insert(
      brandId,
      {
        operationId,
        output,
        state: fresh ? 'available' : 'stale',
        provenance: {
          promptVersion: provenance.prompt_version,
          modelVersion: provenance.model,
          pipelineVersion: provenance.pipeline_version,
        },
      },
      tx,
    );
  }

  fail(
    { brandId, id, attempts, type }: Pick<AiOperation, 'brandId' | 'id' | 'attempts' | 'type'>,
    failure: Failure,
    tx?: Transaction,
  ) {
    const recordFailure = async (tx: Transaction) => {
      await this.operations.transition(
        brandId,
        id,
        'running',
        'failed',
        {
          failureCode: failure.code,
          failureReason: failureReasons[failure.code],
          expectedAttempts: attempts,
        },
        tx,
      );
      if (isProcessingOperation(type)) {
        await this.ingestion.finish(
          brandId,
          id,
          processingFailure(
            type,
            failureReasons[failure.code],
            failure.code === 'ai_failed'
              ? { code: failure.details.code, maxPages: this.config.INGESTION_MAX_PAGES }
              : undefined,
          ),
          tx,
        );
      }
      if ('refused' in failure) {
        await this.diagnostics.insert(
          brandId,
          { operationId: id, kind: 'invalid_request', details: { reason: failure.refused } },
          tx,
        );
      }
      if ('details' in failure) {
        // Materialize the diagnostic as JSON using only the allowed fields.
        const details =
          'errors' in failure.details
            ? {
                errors: failure.details.errors.map(({ path, message, keyword }) => ({
                  path,
                  message,
                  keyword,
                })),
                output: failure.details.output,
              }
            : failure.details;
        await this.diagnostics.insert(
          brandId,
          { operationId: id, kind: failure.code, details },
          tx,
        );
      }
    };
    return tx ? recordFailure(tx) : this.db.transaction(recordFailure);
  }
}

function isDuplicateProposal(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  if (
    'code' in error &&
    error.code === '23505' &&
    'constraint' in error &&
    error.constraint === 'ai_proposals_operation_id_unique'
  )
    return true;
  return 'cause' in error && isDuplicateProposal(error.cause);
}
