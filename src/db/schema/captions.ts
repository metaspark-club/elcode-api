import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { aiOperations } from './ai-integration.js';
import { brands } from './brands.js';
import { primaryId } from './columns.js';
import { posts } from './posts.js';

const brandId = () =>
  uuid('brand_id')
    .notNull()
    .references(() => brands.id);
const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

/** Which operations wrote captions for which brief revision of a post. */
export const postCaptionRuns = pgTable(
  'post_caption_runs',
  {
    id: primaryId(),
    brandId: brandId(),
    postId: uuid('post_id').notNull(),
    operationId: uuid('operation_id').notNull(),
    briefRevision: integer('brief_revision').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique('post_caption_runs_operation_unique').on(t.operationId),
    index('post_caption_runs_post_index').on(t.brandId, t.postId, t.createdAt),
    foreignKey({
      name: 'post_caption_runs_post_fk',
      columns: [t.postId, t.brandId],
      foreignColumns: [posts.id, posts.brandId],
    }),
    foreignKey({
      name: 'post_caption_runs_operation_fk',
      columns: [t.operationId, t.brandId],
      foreignColumns: [aiOperations.id, aiOperations.brandId],
    }),
  ],
);

/**
 * Append-only caption text; the database rejects changes to stored rows. The latest revision is
 * the post's caption; approving appends an approved copy, so an approval always names exact
 * text and any later edit cancels it.
 */
export const postCaptionRevisions = pgTable(
  'post_caption_revisions',
  {
    id: primaryId(),
    brandId: brandId(),
    postId: uuid('post_id').notNull(),
    revision: integer('revision').notNull(),
    briefRevision: integer('brief_revision').notNull(),
    text: text('text').notNull(),
    approved: boolean('approved').notNull().default(false),
    /** The facts this text states (D-37), checked again at caption approval. */
    factIds: text('fact_ids')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    createdAt: createdAt(),
  },
  (t) => [
    unique('post_caption_revisions_post_revision_unique').on(t.postId, t.revision),
    unique('post_caption_revisions_brand_post_id_unique').on(t.brandId, t.postId, t.id),
    foreignKey({
      name: 'post_caption_revisions_post_fk',
      columns: [t.postId, t.brandId],
      foreignColumns: [posts.id, posts.brandId],
    }),
    check('post_caption_revisions_revision_check', sql`${t.revision} >= 1`),
  ],
);

/** Requests to rewrite one field of an exact caption revision (D-37). */
export const postCaptionRewrites = pgTable(
  'post_caption_rewrites',
  {
    id: primaryId(),
    brandId: brandId(),
    postId: uuid('post_id').notNull(),
    operationId: uuid('operation_id').notNull(),
    captionRevision: integer('caption_revision').notNull(),
    fieldRole: text('field_role', { enum: ['hook', 'cta'] }).notNull(),
    currentText: text('current_text').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique('post_caption_rewrites_operation_unique').on(t.operationId),
    index('post_caption_rewrites_post_index').on(t.brandId, t.postId, t.createdAt),
    foreignKey({
      name: 'post_caption_rewrites_post_fk',
      columns: [t.postId, t.brandId],
      foreignColumns: [posts.id, posts.brandId],
    }),
    foreignKey({
      name: 'post_caption_rewrites_operation_fk',
      columns: [t.operationId, t.brandId],
      foreignColumns: [aiOperations.id, aiOperations.brandId],
    }),
    check('post_caption_rewrites_field_role_check', sql`${t.fieldRole} in ('hook', 'cta')`),
  ],
);
