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
  text,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import type { FactSourceLocator } from '../../knowledge/fact-source.js';
import {
  factSources,
  factStatuses,
  factTypes,
  newFactState,
  publicUses,
  supportLevels,
} from '../../knowledge/facts.rules.js';
import { brands } from './brands.js';
import { primaryId, timestamps } from './columns.js';
import { evidenceItems } from './ingestion.js';

const sqlChoices = (choices: readonly string[]) =>
  sql.join(
    choices.map((choice) => sql.raw(`'${choice}'`)),
    sql`, `,
  );

export const facts = pgTable(
  'facts',
  {
    id: primaryId(),
    brandId: uuid('brand_id')
      .notNull()
      .references(() => brands.id),
    statement: text('statement').notNull(),
    type: text('type', { enum: factTypes }).notNull(),
    source: text('source', { enum: factSources }).notNull().default('user_statement'),
    sourceLocator: jsonb('source_locator').$type<FactSourceLocator>(),
    evidenceId: uuid('evidence_id'),
    needsRecheck: boolean('needs_recheck').notNull().default(false),
    status: text('status', { enum: factStatuses }).notNull().default(newFactState.status),
    publicUse: text('public_use', { enum: publicUses }).notNull().default(newFactState.publicUse),
    condition: text('condition'),
    validFrom: date('valid_from'),
    validTo: date('valid_to'),
    supportLevel: text('support_level', { enum: supportLevels }).notNull().default('stated'),
    linkedFields: text('linked_fields')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    revision: integer('revision').notNull().default(1),
    ...timestamps(),
  },
  (t) => [
    index('facts_brand_status_id_idx').on(t.brandId, t.status, t.id),
    index('facts_brand_source_revision_idx').on(
      t.brandId,
      sql`(${t.sourceLocator}->>'source_revision_id')`,
    ),
    unique('facts_brand_evidence_unique').on(t.brandId, t.evidenceId),
    foreignKey({
      name: 'facts_evidence_fk',
      columns: [t.brandId, t.evidenceId],
      foreignColumns: [evidenceItems.brandId, evidenceItems.id],
    }),
    check('facts_statement_check', sql`${t.statement} ~ '[^[:space:]]'`),
    check('facts_type_check', sql`${t.type} in (${sqlChoices(factTypes)})`),
    check(
      'facts_source_check',
      sql`(
      (${t.source} = 'user_statement' and ${t.evidenceId} is null)
      or (${t.source} = 'evidence' and ${t.evidenceId} is not null and ${t.sourceLocator} is not null)
    )`,
    ),
    check('facts_status_check', sql`${t.status} in (${sqlChoices(factStatuses)})`),
    check('facts_public_use_check', sql`${t.publicUse} in (${sqlChoices(publicUses)})`),
    check('facts_support_level_check', sql`${t.supportLevel} in (${sqlChoices(supportLevels)})`),
    check('facts_revision_check', sql`${t.revision} >= 1`),
    check('facts_valid_dates_check', sql`${t.validTo} >= ${t.validFrom}`),
    check(
      'facts_conditional_use_check',
      sql`${t.publicUse} <> 'conditional' OR (${t.condition} IS NOT NULL AND ${t.condition} ~ '[^[:space:]]')`,
    ),
  ],
);
