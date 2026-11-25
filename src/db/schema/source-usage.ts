import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  foreignKey,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { peopleConsents, usageDecisions } from '../../sources/source-usage.rules.js';
import { timestamps } from './columns.js';
import { sourceRevisions } from './sources.js';

const usageColumns = () => ({
  brandId: uuid('brand_id').notNull(),
  fileId: uuid('file_id').notNull(),
  sourceRevision: integer('source_revision').notNull(),
  revision: integer('revision').notNull(),
  decision: text('decision', { enum: usageDecisions }).notNull(),
  rightsConfirmed: boolean('rights_confirmed').notNull(),
  peoplePresent: boolean('people_present'),
  peopleConsent: text('people_consent', { enum: peopleConsents }),
  reuse: text('reuse'),
  avoid: text('avoid'),
});

export const sourceUsageDecisions = pgTable(
  'source_usage_decisions',
  { ...usageColumns(), ...timestamps() },
  (t) => [
    primaryKey({
      name: 'source_usage_decisions_pk',
      columns: [t.brandId, t.fileId, t.sourceRevision],
    }),
    foreignKey({
      name: 'source_usage_decisions_brand_file_revision_fk',
      columns: [t.brandId, t.fileId, t.sourceRevision],
      foreignColumns: [sourceRevisions.brandId, sourceRevisions.fileId, sourceRevisions.revision],
    }),
    check('source_usage_decisions_revision_check', sql`${t.revision} >= 1`),
    check(
      'source_usage_decisions_decision_check',
      sql`${t.decision} in ('use_in_posts', 'reference_only', 'do_not_use')`,
    ),
    check(
      'source_usage_decisions_consent_check',
      sql`${t.peopleConsent} in ('yes', 'no', 'unknown')`,
    ),
    check(
      'source_usage_decisions_post_use_check',
      sql`${t.decision} <> 'use_in_posts' or (
        ${t.rightsConfirmed}
        and ${t.peopleConsent} is distinct from 'unknown'
        and (${t.peoplePresent} is not true or ${t.peopleConsent} is not distinct from 'yes')
      )`,
    ),
  ],
);

export const sourceUsageDecisionLog = pgTable(
  'source_usage_decision_log',
  { ...usageColumns(), createdAt: timestamp('created_at', { withTimezone: true }).notNull() },
  (t) => [
    primaryKey({
      name: 'source_usage_decision_log_pk',
      columns: [t.brandId, t.fileId, t.sourceRevision, t.revision],
    }),
    foreignKey({
      name: 'source_usage_decision_log_decision_fk',
      columns: [t.brandId, t.fileId, t.sourceRevision],
      foreignColumns: [
        sourceUsageDecisions.brandId,
        sourceUsageDecisions.fileId,
        sourceUsageDecisions.sourceRevision,
      ],
    }),
  ],
);
