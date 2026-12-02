import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { answerStates } from '../../strategy/question-fields.js';
import type { AnswerValue } from '../../strategy/question-fields.js';
import { reviewableSectionIds } from '../../strategy/strategy-package.rules.js';
import type { StoredPackageContent } from '../../strategy/strategy-package.rules.js';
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

export const strategySectionReviews = pgTable(
  'strategy_section_reviews',
  {
    id: primaryId(),
    brandId: uuid('brand_id')
      .notNull()
      .references(() => brands.id),
    sectionId: text('section_id', { enum: reviewableSectionIds }).notNull(),
    answerRevisions: jsonb('answer_revisions').$type<Record<string, number>>().notNull(),
    withGaps: boolean('with_gaps').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('strategy_section_reviews_brand_section_idx').on(t.brandId, t.sectionId, t.createdAt),
    check(
      'strategy_section_reviews_section_check',
      sql`${t.sectionId} in (${sql.join(
        reviewableSectionIds.map((id) => sql.raw(`'${id}'`)),
        sql`, `,
      )})`,
    ),
  ],
);

export const strategyPackageVersions = pgTable(
  'strategy_package_versions',
  {
    id: primaryId(),
    brandId: uuid('brand_id')
      .notNull()
      .references(() => brands.id),
    number: integer('number').notNull(),
    content: jsonb('content').$type<StoredPackageContent>().notNull(),
    publishedAt: timestamp('published_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('strategy_package_versions_brand_number_unique').on(t.brandId, t.number),
    unique('strategy_package_versions_id_brand_unique').on(t.id, t.brandId),
    check('strategy_package_versions_number_check', sql`${t.number} >= 1`),
  ],
);
