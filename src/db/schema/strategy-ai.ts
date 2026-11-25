import type { IngestionAnalyseAnswersOutput } from '@elcode-org/contracts';
import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { aiOperations } from './ai-integration.js';
import { primaryId, timestamps } from './columns.js';
import { strategyAnswerRevisions } from './strategy.js';

export interface SuggestionTarget {
  fieldKey: string;
  questionId: string;
  answerRevision: number;
}

export type EvidenceReviewStatus = 'confirmed' | 'proposed';

export interface SuggestionSource {
  evidence_id: string;
  kind: 'evidence' | 'fact';
  // Rows written before review status was captured can derive it from their source kind.
  review_status?: EvidenceReviewStatus;
  fact_revision: number | null;
  source_revision_id: string;
  file_id: string;
  revision: number;
  file_name: string;
  quote: string;
}

export const strategySuggestionBatches = pgTable(
  'strategy_suggestion_batches',
  {
    brandId: uuid('brand_id').notNull(),
    operationId: uuid('operation_id').primaryKey(),
    targets: jsonb('targets').$type<SuggestionTarget[]>().notNull(),
    gaps: jsonb('gaps').$type<Record<string, number>>().notNull(),
    sources: jsonb('sources').$type<SuggestionSource[]>().notNull(),
  },
  (t) => [
    foreignKey({
      name: 'strategy_suggestion_batches_operation_fk',
      columns: [t.operationId, t.brandId],
      foreignColumns: [aiOperations.id, aiOperations.brandId],
    }),
    unique('strategy_suggestion_batches_brand_operation_unique').on(t.brandId, t.operationId),
  ],
);

export const suggestionStatuses = ['open', 'accepted', 'dismissed'] as const;

export const strategySuggestions = pgTable(
  'strategy_suggestions',
  {
    id: primaryId(),
    brandId: uuid('brand_id').notNull(),
    operationId: uuid('operation_id').notNull(),
    questionId: text('question_id').notNull(),
    fieldKey: text('field_key').notNull(),
    answerRevision: integer('answer_revision').notNull(),
    text: text('text').notNull(),
    sources: jsonb('sources').$type<SuggestionSource[]>().notNull(),
    status: text('status', { enum: suggestionStatuses }).notNull().default('open'),
    stale: boolean('stale').notNull(),
    ...timestamps(),
  },
  (t) => [
    foreignKey({
      name: 'strategy_suggestions_batch_fk',
      columns: [t.brandId, t.operationId],
      foreignColumns: [strategySuggestionBatches.brandId, strategySuggestionBatches.operationId],
    }),
    unique('strategy_suggestions_operation_field_unique').on(t.operationId, t.fieldKey),
    index('strategy_suggestions_brand_created_idx').on(t.brandId, t.createdAt, t.id),
    check('strategy_suggestions_revision_check', sql`${t.answerRevision} >= 0`),
    check(
      'strategy_suggestions_status_check',
      sql`${t.status} in ('open', 'accepted', 'dismissed')`,
    ),
  ],
);

export const answerAnalyses = pgTable(
  'answer_analyses',
  {
    brandId: uuid('brand_id').notNull(),
    questionId: text('question_id').notNull(),
    answerRevision: integer('answer_revision').notNull(),
    operationId: uuid('operation_id').notNull(),
    statements: jsonb('statements').$type<IngestionAnalyseAnswersOutput['statements']>().notNull(),
    claims: jsonb('claims').$type<IngestionAnalyseAnswersOutput['claims']>().notNull(),
    gaps: jsonb('gaps').$type<IngestionAnalyseAnswersOutput['gaps']>().notNull(),
    ...timestamps(),
  },
  (t) => [
    foreignKey({
      name: 'answer_analyses_answer_fk',
      columns: [t.brandId, t.questionId, t.answerRevision],
      foreignColumns: [
        strategyAnswerRevisions.brandId,
        strategyAnswerRevisions.questionId,
        strategyAnswerRevisions.revision,
      ],
    }),
    foreignKey({
      name: 'answer_analyses_operation_fk',
      columns: [t.operationId, t.brandId],
      foreignColumns: [aiOperations.id, aiOperations.brandId],
    }),
    primaryKey({ columns: [t.brandId, t.questionId, t.answerRevision] }),
    unique('answer_analyses_operation_unique').on(t.operationId),
  ],
);
