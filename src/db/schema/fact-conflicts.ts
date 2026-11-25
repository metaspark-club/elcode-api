import { sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import type { ConflictStatement } from '../../knowledge/conflict-detection.rules.js';
import { aiOperations } from './ai-integration.js';
import { brands } from './brands.js';
import { primaryId, timestamps } from './columns.js';

type ConflictResolution = { kept_statement_ids: string[]; note: string | null };

export const conflictDetectionCursors = pgTable('conflict_detection_cursors', {
  brandId: uuid('brand_id')
    .primaryKey()
    .references(() => brands.id),
  nextOffset: integer('next_offset').notNull().default(0),
});

export const factConflicts = pgTable(
  'fact_conflicts',
  {
    id: primaryId(),
    brandId: uuid('brand_id').notNull(),
    operationId: uuid('operation_id').notNull(),
    statementKey: text('statement_key').notNull(),
    statements: jsonb('statements').$type<ConflictStatement[]>().notNull(),
    topic: text('topic').notNull(),
    explanation: text('explanation').notNull(),
    severity: text('severity', { enum: ['material', 'minor'] }).notNull(),
    suggestedQuestion: text('suggested_question').notNull(),
    status: text('status', { enum: ['open', 'resolved', 'dismissed'] })
      .notNull()
      .default('open'),
    revision: integer('revision').notNull().default(1),
    resolution: jsonb('resolution').$type<ConflictResolution>(),
    decidedBy: text('decided_by'),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    ...timestamps(),
  },
  (t) => [
    foreignKey({
      name: 'fact_conflicts_operation_fk',
      columns: [t.operationId, t.brandId],
      foreignColumns: [aiOperations.id, aiOperations.brandId],
    }),
    unique('fact_conflicts_brand_statement_key_unique').on(t.brandId, t.statementKey),
    index('fact_conflicts_brand_status_idx').on(t.brandId, t.status),
    check(
      'fact_conflicts_statement_count_check',
      sql`jsonb_array_length(${t.statements}) between 2 and 8`,
    ),
    check('fact_conflicts_status_check', sql`${t.status} in ('open', 'resolved', 'dismissed')`),
    check('fact_conflicts_severity_check', sql`${t.severity} in ('material', 'minor')`),
    check('fact_conflicts_revision_check', sql`${t.revision} >= 1`),
    check(
      'fact_conflicts_decision_check',
      sql`(
      (${t.status} = 'open' and ${t.decidedAt} is null and ${t.decidedBy} is null) or
      (${t.status} <> 'open' and ${t.decidedAt} is not null and ${t.decidedBy} is not null)
    ) and ((${t.status} = 'resolved') = (${t.resolution} is not null))`,
    ),
  ],
);
