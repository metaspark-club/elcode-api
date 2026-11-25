import { sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { aiOperations } from './ai-integration.js';
import { brands } from './brands.js';
import { primaryId, timestamps } from './columns.js';
import { strategyAnswerRevisions } from './strategy.js';

export const followUpQuestions = pgTable(
  'follow_up_questions',
  {
    id: primaryId(),
    brandId: uuid('brand_id')
      .notNull()
      .references(() => brands.id),
    operationId: uuid('operation_id').notNull(),
    questionId: text('question_id').notNull(),
    fieldKeys: text('field_keys').array().notNull(),
    text: text('text').notNull(),
    status: text('status', { enum: ['open', 'answered', 'dismissed'] })
      .notNull()
      .default('open'),
    revision: integer('revision').notNull().default(1),
    answerRevision: integer('answer_revision'),
    ...timestamps(),
  },
  (t) => [
    foreignKey({
      name: 'follow_up_questions_operation_fk',
      columns: [t.operationId, t.brandId],
      foreignColumns: [aiOperations.id, aiOperations.brandId],
    }),
    foreignKey({
      name: 'follow_up_questions_answer_fk',
      columns: [t.brandId, t.questionId, t.answerRevision],
      foreignColumns: [
        strategyAnswerRevisions.brandId,
        strategyAnswerRevisions.questionId,
        strategyAnswerRevisions.revision,
      ],
    }),
    // Ordered so the oldest open question is an index scan.
    index('follow_up_questions_brand_status_idx').on(t.brandId, t.status, t.createdAt, t.id),
    check('follow_up_questions_fields_check', sql`cardinality(${t.fieldKeys}) > 0`),
    check('follow_up_questions_revision_check', sql`${t.revision} >= 1`),
    check(
      'follow_up_questions_status_check',
      sql`(${t.status} = 'answered' and ${t.answerRevision} is not null)
        or (${t.status} in ('open', 'dismissed') and ${t.answerRevision} is null)`,
    ),
  ],
);

export const followUpBatches = pgTable('follow_up_question_batches', {
  brandId: uuid('brand_id')
    .primaryKey()
    .references(() => brands.id),
  scheduledAt: timestamp('scheduled_at', { withTimezone: true }).notNull(),
});
