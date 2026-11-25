import { sql } from 'drizzle-orm';
import {
  check,
  date,
  foreignKey,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { factSources, factStatuses, factTypes, publicUses } from '../../knowledge/fact.rules.js';
import { brands } from './brands.js';
import { primaryId } from './columns.js';

export const facts = pgTable(
  'facts',
  {
    id: primaryId(),
    brandId: uuid('brand_id')
      .notNull()
      .references(() => brands.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique('facts_id_brand_unique').on(t.id, t.brandId)],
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
    publicUse: text('public_use', { enum: publicUses }).notNull(),
    condition: text('condition'),
    validFrom: date('valid_from', { mode: 'string' }),
    validTo: date('valid_to', { mode: 'string' }),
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
    check('fact_revisions_revision_check', sql`${t.revision} >= 1`),
    check(
      'fact_revisions_status_check',
      sql`${t.status} in (${sql.join(
        factStatuses.map((value) => sql.raw(`'${value}'`)),
        sql`, `,
      )})`,
    ),
    check(
      'fact_revisions_type_check',
      sql`${t.type} in (${sql.join(
        factTypes.map((value) => sql.raw(`'${value}'`)),
        sql`, `,
      )})`,
    ),
    check(
      'fact_revisions_source_check',
      sql`${t.source} in (${sql.join(
        factSources.map((value) => sql.raw(`'${value}'`)),
        sql`, `,
      )})`,
    ),
    check(
      'fact_revisions_public_use_check',
      sql`${t.publicUse} in (${sql.join(
        publicUses.map((value) => sql.raw(`'${value}'`)),
        sql`, `,
      )})`,
    ),
    check(
      'fact_revisions_condition_check',
      sql`(${t.publicUse} = 'conditional') = (${t.condition} is not null)`,
    ),
    check(
      'fact_revisions_dates_check',
      sql`${t.validFrom} is null or ${t.validTo} is null or ${t.validFrom} <= ${t.validTo}`,
    ),
  ],
);
