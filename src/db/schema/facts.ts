import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  pgView,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import type { FactSourceLocator } from '../../knowledge/fact-source.js';
import {
  factSources,
  factStatuses,
  factTypes,
  publicUses,
  supportLevels,
} from '../../knowledge/facts.rules.js';
import { brands } from './brands.js';
import { primaryId } from './columns.js';
import { evidenceItems } from './ingestion.js';

const sqlChoices = (choices: readonly string[]) =>
  sql.join(
    choices.map((choice) => sql.raw(`'${choice}'`)),
    sql`, `,
  );

/**
 * One row per fact. Content lives in append-only `fact_revisions`; `current_revision`
 * points at the latest one, so a fact changes by inserting a revision and moving the
 * pointer with a compare-and-set update (which also takes the row lock).
 */
export const facts = pgTable(
  'facts',
  {
    id: primaryId(),
    brandId: uuid('brand_id')
      .notNull()
      .references(() => brands.id),
    /** Set when the fact was confirmed from an evidence item; one fact per item. */
    evidenceId: uuid('evidence_id'),
    currentRevision: integer('current_revision').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('facts_id_brand_unique').on(t.id, t.brandId),
    unique('facts_brand_evidence_unique').on(t.brandId, t.evidenceId),
    foreignKey({
      name: 'facts_evidence_fk',
      columns: [t.brandId, t.evidenceId],
      foreignColumns: [evidenceItems.brandId, evidenceItems.id],
    }),
    check('facts_current_revision_check', sql`${t.currentRevision} >= 1`),
  ],
);

export const factRevisions = pgTable(
  'fact_revisions',
  {
    id: primaryId(),
    brandId: uuid('brand_id')
      .notNull()
      .references(() => brands.id),
    factId: uuid('fact_id').notNull(),
    revision: integer('revision').notNull(),
    status: text('status', { enum: factStatuses }).notNull(),
    statement: text('statement').notNull(),
    type: text('type', { enum: factTypes }).notNull(),
    source: text('source', { enum: factSources }).notNull().default('user_statement'),
    sourceLocator: jsonb('source_locator').$type<FactSourceLocator>(),
    publicUse: text('public_use', { enum: publicUses }).notNull(),
    condition: text('condition'),
    validFrom: date('valid_from', { mode: 'string' }),
    validTo: date('valid_to', { mode: 'string' }),
    supportLevel: text('support_level', { enum: supportLevels }).notNull().default('stated'),
    linkedFields: text('linked_fields')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    /** Set when the file version behind the fact was replaced or archived. */
    needsRecheck: boolean('needs_recheck').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: 'fact_revisions_fact_brand_fk',
      columns: [t.factId, t.brandId],
      foreignColumns: [facts.id, facts.brandId],
    }),
    unique('fact_revisions_fact_revision_unique').on(t.factId, t.revision),
    index('fact_revisions_brand_fact_idx').on(t.brandId, t.factId, t.revision),
    index('fact_revisions_brand_source_revision_idx').on(
      t.brandId,
      sql`(${t.sourceLocator}->>'source_revision_id')`,
    ),
    check('fact_revisions_revision_check', sql`${t.revision} >= 1`),
    check('fact_revisions_status_check', sql`${t.status} in (${sqlChoices(factStatuses)})`),
    check('fact_revisions_type_check', sql`${t.type} in (${sqlChoices(factTypes)})`),
    check(
      'fact_revisions_source_check',
      sql`(${t.source} = 'user_statement' and ${t.sourceLocator} is null) or (${t.source} = 'evidence' and ${t.sourceLocator} is not null)`,
    ),
    check('fact_revisions_public_use_check', sql`${t.publicUse} in (${sqlChoices(publicUses)})`),
    check(
      'fact_revisions_condition_check',
      sql`(${t.publicUse} = 'conditional') = (${t.condition} is not null)`,
    ),
    check(
      'fact_revisions_dates_check',
      sql`${t.validFrom} is null or ${t.validTo} is null or ${t.validFrom} <= ${t.validTo}`,
    ),
    check(
      'fact_revisions_support_level_check',
      sql`${t.supportLevel} in (${sqlChoices(supportLevels)})`,
    ),
  ],
);

/**
 * The current revision of every fact, shaped like a single table. Read-only: write
 * through `FactsRepository`. Row locks taken on this view (`for share of`) lock the
 * underlying `facts` row, which every write updates.
 */
export const currentFacts = pgView('current_facts', {
  id: uuid('id').notNull(),
  brandId: uuid('brand_id').notNull(),
  evidenceId: uuid('evidence_id'),
  revision: integer('revision').notNull(),
  status: text('status', { enum: factStatuses }).notNull(),
  statement: text('statement').notNull(),
  type: text('type', { enum: factTypes }).notNull(),
  source: text('source', { enum: factSources }).notNull(),
  sourceLocator: jsonb('source_locator').$type<FactSourceLocator>(),
  publicUse: text('public_use', { enum: publicUses }).notNull(),
  condition: text('condition'),
  validFrom: date('valid_from', { mode: 'string' }),
  validTo: date('valid_to', { mode: 'string' }),
  supportLevel: text('support_level', { enum: supportLevels }).notNull(),
  linkedFields: text('linked_fields').array().notNull(),
  needsRecheck: boolean('needs_recheck').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
}).as(sql`select f.id, f.brand_id, f.evidence_id, r.revision, r.status, r.statement, r.type,
  r.source, r.source_locator, r.public_use, r.condition, r.valid_from, r.valid_to,
  r.support_level, r.linked_fields, r.needs_recheck, f.created_at, r.created_at as updated_at
  from ${facts} f
  join ${factRevisions} r
    on r.fact_id = f.id and r.brand_id = f.brand_id and r.revision = f.current_revision`);

export type CurrentFact = typeof currentFacts.$inferSelect;
