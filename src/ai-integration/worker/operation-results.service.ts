import { Inject, Injectable } from '@nestjs/common';
import type { Provenance, ValidationIssue } from '@elcode-org/contracts';
import { InvalidStateTransitionError } from '../../common/errors/persistence.errors.js';
import { DATABASE } from '../../db/db.js';
import type { Db } from '../../db/db.js';
import { AiOperationsRepository } from '../ai-operations.repository.js';
import type { AiOperation } from '../ai-operations.repository.js';
import { FreshnessChecker } from '../freshness-checker.js';
import type { Dependency, Json } from '../input-hash.js';
import { OperationDiagnosticsRepository } from '../operation-diagnostics.repository.js';
import { ProposalsRepository } from '../proposals.repository.js';

const invalidResultReason = 'The AI service returned a result that failed validation.';
export const failureReasons = {
  internal: 'The operation could not be completed.',
  timeout: 'The AI service did not finish in time.',
  ai_failed: 'The AI service could not complete this request.',
  invalid_output: invalidResultReason,
  invalid_content: invalidResultReason,
  retries_exhausted: 'The operation could not be completed after several attempts.',
};
type Failure =
  | { code: 'internal' | 'timeout' | 'retries_exhausted' }
  | { code: 'ai_failed'; details: { code: string; retryable: boolean } }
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
  ) {}

  async accept(
    { brandId, id, attempts }: Pick<AiOperation, 'brandId' | 'id' | 'attempts'>,
    dependencies: Dependency[],
    { output, provenance }: { output: Json; provenance: Provenance },
  ) {
    try {
      await this.db.transaction(async (tx) => {
        const operation = await this.operations.getForUpdate(brandId, id, tx);
        if (operation?.state === 'cancelled') return;
        if (operation?.state !== 'running' || operation.attempts !== attempts)
          throw new InvalidStateTransitionError();
        const fresh = await this.freshness.isFresh(brandId, dependencies, tx);
        const proposal = await this.proposals.insert(
          brandId,
          {
            operationId: id,
            output,
            provenance: {
              promptVersion: provenance.prompt_version,
              modelVersion: provenance.model,
              pipelineVersion: provenance.pipeline_version,
            },
          },
          tx,
        );
        if (!fresh) await this.proposals.transition(brandId, proposal.id, 'available', 'stale', tx);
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

  fail(
    { brandId, id, attempts }: Pick<AiOperation, 'brandId' | 'id' | 'attempts'>,
    failure: Failure,
  ) {
    return this.db.transaction(async (tx) => {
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
    });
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
