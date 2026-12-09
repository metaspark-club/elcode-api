import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { AiOperationsService } from '../ai-integration/ai-operations.service.js';
import type { Dependency } from '../ai-integration/input-hash.js';
import { ApiError } from '../common/errors/api.error.js';
import { APP_CONFIG } from '../config/config.js';
import type { AppConfig } from '../config/config.js';
import { BrandsRepository } from '../db/brands.repository.js';
import { DATABASE } from '../db/db.js';
import type { Db, Transaction } from '../db/db.js';
import type { EvidenceReviewStatus, SuggestionTarget } from '../db/schema/strategy-ai.js';
import { strategySections } from './question-catalog.js';
import { hasAnswerContent } from './question-fields.js';
import { StrategyAiRepository } from './strategy-ai.repository.js';
import type { SuggestionRow } from './strategy-ai.repository.js';
import {
  contextFieldKey,
  suggestAnswers,
  SUGGESTION_BATCH_SIZE,
  suggestionQuestion,
} from './strategy-ai.rules.js';
import { StrategyAnswersRepository } from './strategy-answers.repository.js';
import {
  evidenceIdentity,
  evidenceInput,
  sourceReference,
  StrategyEvidenceRepository,
} from './strategy-evidence.repository.js';
import { brandNotFound } from '../common/parse.js';
import { deadlineFromNow } from '../ai-integration/operation-deadline.js';

export function suggestionNotFound() {
  return new ApiError(404, 'NOT_FOUND', 'Suggestion not found');
}

function serializeSuggestion(
  row: SuggestionRow,
  stale: boolean,
  available: ReadonlyMap<string, EvidenceReviewStatus>,
) {
  return {
    id: row.id,
    question_id: row.questionId,
    field_key: row.fieldKey,
    answer_revision: row.answerRevision,
    text: row.text,
    sources: row.sources.map((source) => ({
      ...source,
      review_status:
        available.get(evidenceIdentity(source)) ??
        source.review_status ??
        (source.kind === 'fact' ? 'confirmed' : 'proposed'),
    })),
    status: row.status,
    stale,
    created_at: row.createdAt.toISOString(),
  };
}

function noEvidence() {
  return new ApiError(
    409,
    'NO_EVIDENCE',
    'Add source-backed evidence before generating suggestions.',
  );
}

function targetKey({ questionId, fieldKey }: Pick<SuggestionTarget, 'questionId' | 'fieldKey'>) {
  return `${questionId}:${fieldKey}`;
}

@Injectable()
export class StrategySuggestionsService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly brands: BrandsRepository,
    private readonly answers: StrategyAnswersRepository,
    private readonly repository: StrategyAiRepository,
    private readonly evidence: StrategyEvidenceRepository,
    private readonly creator: AiOperationsService,
  ) {}

  generate(brandId: string, sectionId?: string) {
    const sections =
      sectionId === undefined
        ? strategySections
        : strategySections.filter((s) => s.id === sectionId);
    return this.db.transaction(async (tx) => {
      if (!(await this.brands.lockForStrategy(brandId, tx))) throw brandNotFound();
      if (!sections.length) throw new ApiError(404, 'NOT_FOUND', 'Section not found');

      const current = new Map(
        (await this.answers.listCurrent(brandId, tx)).map((row) => [row.questionId, row]),
      );
      const knownGaps = new Set<string>();
      const gaps: Record<string, number> = {};
      for (const section of strategySections) {
        for (const question of section.questions) {
          const answer = current.get(question.id);
          if (answer?.state !== 'decide_later') continue;
          gaps[question.id] = answer.revision;
          for (const field of question.fields) knownGaps.add(contextFieldKey(question, field));
        }
      }

      const requested = sections.flatMap((section) =>
        section.questions.flatMap((question) => {
          const answer = current.get(question.id);
          if (answer && answer.state !== 'empty' && answer.state !== 'suggested') return [];
          return question.fields.flatMap((field) => {
            if (hasAnswerContent(answer?.value[field.key])) return [];
            const input = suggestionQuestion(question, field);
            return [
              {
                input,
                target: {
                  fieldKey: input.field_key,
                  questionId: question.id,
                  answerRevision: answer?.revision ?? 0,
                } satisfies SuggestionTarget,
              },
            ];
          });
        }),
      );

      if (!requested.length) {
        if (!(await this.evidence.select(brandId, tx)).length) throw noEvidence();
        return { operation_ids: [] };
      }

      const revisions = new Map([...current].map(([id, row]) => [id, row.revision]));
      const open = await this.repository.listSuggestions(brandId, tx, true);
      const { stale } = await this.suggestionState(brandId, open, tx, revisions);
      const reusable = new Map<string, string>();
      for (const row of open) {
        const key = targetKey(row);
        if (!stale.has(row.id) && !reusable.has(key)) reusable.set(key, row.operationId);
      }
      for (const { operationId, targets } of await this.repository.reusableBatches(brandId, tx)) {
        for (const target of targets) {
          const key = targetKey(target);
          if (!reusable.has(key)) reusable.set(key, operationId);
        }
      }
      const operationIds = new Set<string>();
      const pending = requested.filter(({ target }) => {
        const operationId = reusable.get(targetKey(target));
        if (!operationId) return true;
        operationIds.add(operationId);
        return false;
      });
      if (!pending.length) return { operation_ids: [...operationIds] };

      // The AI contract shares one evidence list across all fields in an operation.
      // Only batch fields whose independently ranked lists match.
      const groups = new Map<
        string,
        {
          targets: typeof requested;
          evidence: Awaited<ReturnType<StrategyEvidenceRepository['select']>>;
        }
      >();
      const byField = await this.evidence.selectForFields(
        brandId,
        pending.map(({ target }) => target.fieldKey),
        tx,
      );
      for (const request of pending) {
        const selected = byField.get(request.target.fieldKey);
        if (!selected?.length) {
          if (operationIds.size) continue;
          throw noEvidence();
        }
        const key = selected.map((row) => evidenceIdentity(sourceReference(row))).join(',');
        const group = groups.get(key);
        if (group) group.targets.push(request);
        else groups.set(key, { targets: [request], evidence: selected });
      }

      for (const { targets, evidence } of groups.values()) {
        const sources = evidence.map(sourceReference);
        const pins = new Map<string, Dependency>();
        for (const source of sources) {
          pins.set(source.source_revision_id, {
            record_type: 'source_revision',
            record_id: source.source_revision_id,
            revision: source.revision,
          });
        }
        const evidenceItems = evidence.map(evidenceInput);
        for (let i = 0; i < targets.length; i += SUGGESTION_BATCH_SIZE) {
          const chunk = targets.slice(i, i + SUGGESTION_BATCH_SIZE);
          const operation = await this.creator.createInTransaction(
            brandId,
            {
              type: suggestAnswers,
              requestId: randomUUID(),
              input: {
                questions: chunk.map(({ input }) => ({ ...input })),
                evidence: evidenceItems,
                ...(knownGaps.size ? { known_gaps: [...knownGaps] } : {}),
              },
              dependsOn: [...pins.values()],
              deadlineAt: deadlineFromNow(this.config),
            },
            tx,
          );
          await this.repository.insertBatch(
            brandId,
            {
              operationId: operation.id,
              targets: chunk.map(({ target }) => target),
              gaps,
              sources,
            },
            tx,
          );
          operationIds.add(operation.id);
        }
      }
      return { operation_ids: [...operationIds] };
    });
  }

  list(brandId: string) {
    return this.db.transaction(
      async (tx) => {
        if (!(await this.brands.getById(brandId, brandId, tx))) throw brandNotFound();
        const rows = await this.repository.listSuggestions(brandId, tx);
        const { stale, available } = await this.suggestionState(brandId, rows, tx);
        return {
          suggestions: rows.map((row) => serializeSuggestion(row, stale.has(row.id), available)),
        };
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
  }

  dismiss(brandId: string, id: string) {
    return this.db.transaction(async (tx) => {
      if (!(await this.brands.lockForStrategy(brandId, tx))) throw suggestionNotFound();
      const row = await this.repository.getSuggestion(brandId, id, tx);
      if (!row) throw suggestionNotFound();
      if (row.status === 'accepted')
        throw new ApiError(409, 'SUGGESTION_CLOSED', 'This suggestion was already accepted.');
      if (row.status === 'open') await this.repository.setStatus(brandId, id, 'dismissed', tx);
      const { stale, available } = await this.suggestionState(brandId, [row], tx);
      return serializeSuggestion({ ...row, status: 'dismissed' }, stale.has(id), available);
    });
  }

  async suggestionState(
    brandId: string,
    rows: SuggestionRow[],
    tx: Transaction,
    revisions?: ReadonlyMap<string, number>,
  ) {
    const current =
      revisions ??
      new Map(
        (await this.answers.listCurrent(brandId, tx)).map(({ questionId, revision }) => [
          questionId,
          revision,
        ]),
      );
    const stale = new Set(
      rows
        .filter((row) => row.stale || row.answerRevision !== (current.get(row.questionId) ?? 0))
        .map(({ id }) => id),
    );
    const available = await this.evidence.current(
      brandId,
      rows.filter((row) => !revisions || !stale.has(row.id)).flatMap(({ sources }) => sources),
      tx,
    );
    for (const row of rows) {
      if (row.sources.some((source) => !available.has(evidenceIdentity(source)))) stale.add(row.id);
    }
    return { stale, available };
  }
}
