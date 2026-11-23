import { sql } from 'drizzle-orm';
import { check, integer, jsonb, pgTable, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';
import { answerStates } from '../../strategy/question-fields.js';
import type { AnswerValue } from '../../strategy/question-fields.js';
import { brands } from './brands.js';
import { primaryId } from './columns.js';

export const strategyAnswerRevisions = pgTable(
  'strategy_answer_revisions',
  {
    id: primaryId(),
    brandId: uuid('brand_id')
      .notNull()
      .references(() => brands.id),
    questionId: text('question_id').notNull(),
    revision: integer('revision').notNull(),
    state: text('state', { enum: answerStates }).notNull(),
    value: jsonb('value').$type<AnswerValue>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('strategy_answer_revisions_brand_question_revision_unique').on(
      t.brandId,
      t.questionId,
      t.revision,
    ),
    check('strategy_answer_revisions_revision_check', sql`${t.revision} >= 1`),
    check(
      'strategy_answer_revisions_state_check',
      sql`${t.state} in (${sql.join(
        answerStates.map((state) => sql.raw(`'${state}'`)),
        sql`, `,
      )})`,
    ),
  ],
);
