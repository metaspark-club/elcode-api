import { sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { postStates } from '../../content/brief.rules.js';
import { customerActions } from '../../settings/workspace-settings.rules.js';
import { brands } from './brands.js';
import { primaryId } from './columns.js';
import { strategyPackageVersions } from './strategy.js';

const sqlChoices = (choices: readonly string[]) =>
  sql.join(
    choices.map((choice) => sql.raw(`'${choice}'`)),
    sql`, `,
  );

export interface BriefPrice {
  item: string;
  amount: number;
  currency: string;
}

/**
 * One row per post (D-33). The brief lives in append-only `post_brief_revisions`;
 * `current_brief_revision` moves with a compare-and-set update, as facts do.
 */
export const posts = pgTable(
  'posts',
  {
    id: primaryId(),
    brandId: uuid('brand_id')
      .notNull()
      .references(() => brands.id),
    name: text('name').notNull(),
    state: text('state', { enum: postStates }).notNull().default('drafting'),
    currentBriefRevision: integer('current_brief_revision').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('posts_id_brand_unique').on(t.id, t.brandId),
    check('posts_current_brief_revision_check', sql`${t.currentBriefRevision} >= 1`),
    check('posts_state_check', sql`${t.state} in (${sqlChoices(postStates)})`),
  ],
);

export const postBriefRevisions = pgTable(
  'post_brief_revisions',
  {
    id: primaryId(),
    brandId: uuid('brand_id')
      .notNull()
      .references(() => brands.id),
    postId: uuid('post_id').notNull(),
    revision: integer('revision').notNull(),
    packageVersionId: uuid('package_version_id').notNull(),
    objectiveId: text('objective_id'),
    segmentId: text('segment_id'),
    pillarId: text('pillar_id'),
    campaignId: text('campaign_id'),
    ctaId: text('cta_id'),
    customerAction: text('customer_action', { enum: customerActions }).notNull(),
    prices: jsonb('prices').$type<BriefPrice[]>().notNull().default([]),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('post_brief_revisions_post_revision_unique').on(t.postId, t.revision),
    foreignKey({
      name: 'post_brief_revisions_post_fk',
      columns: [t.postId, t.brandId],
      foreignColumns: [posts.id, posts.brandId],
    }),
    foreignKey({
      name: 'post_brief_revisions_package_version_fk',
      columns: [t.packageVersionId, t.brandId],
      foreignColumns: [strategyPackageVersions.id, strategyPackageVersions.brandId],
    }),
    check('post_brief_revisions_revision_check', sql`${t.revision} >= 1`),
    check(
      'post_brief_revisions_customer_action_check',
      sql`${t.customerAction} in (${sqlChoices(customerActions)})`,
    ),
    check(
      'post_brief_revisions_prices_check',
      sql`jsonb_typeof(${t.prices}) = 'array' and jsonb_array_length(${t.prices}) <= 20`,
    ),
  ],
);

export type PostRow = typeof posts.$inferSelect;
export type BriefRevisionRow = typeof postBriefRevisions.$inferSelect;
