import type { DesignDocument } from '@elcode-org/contracts';
import { sql } from 'drizzle-orm';
import {
  bigint,
  check,
  foreignKey,
  integer,
  index,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { aiOperations } from './ai-integration.js';
import { postCaptionRevisions } from './captions.js';
import { primaryId } from './columns.js';
import { posts } from './posts.js';

export const postDesignRuns = pgTable(
  'post_design_runs',
  {
    id: bigint('id', { mode: 'bigint' }).primaryKey().generatedAlwaysAsIdentity(),
    brandId: uuid('brand_id').notNull(),
    postId: uuid('post_id').notNull(),
    operationId: uuid('operation_id').notNull(),
    captionRevisionId: uuid('caption_revision_id').notNull(),
  },
  (t) => [
    unique('post_design_runs_operation_unique').on(t.operationId),
    index('post_design_runs_post_index').on(t.brandId, t.postId, t.id),
    foreignKey({
      name: 'post_design_runs_operation_fk',
      columns: [t.operationId, t.brandId],
      foreignColumns: [aiOperations.id, aiOperations.brandId],
    }),
    foreignKey({
      name: 'post_design_runs_caption_revision_fk',
      columns: [t.brandId, t.postId, t.captionRevisionId],
      foreignColumns: [
        postCaptionRevisions.brandId,
        postCaptionRevisions.postId,
        postCaptionRevisions.id,
      ],
    }),
  ],
);

export const generatedAssets = pgTable(
  'generated_assets',
  {
    brandId: uuid('brand_id').notNull(),
    assetId: text('asset_id').notNull(),
    s3Key: text('s3_key').notNull(),
    width: bigint('width', { mode: 'number' }).notNull(),
    height: bigint('height', { mode: 'number' }).notNull(),
    model: text('model').notNull(),
    modelVersion: text('model_version').notNull(),
    seed: bigint('seed', { mode: 'number' }).notNull(),
    operationId: uuid('operation_id').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.brandId, t.assetId] }),
    foreignKey({
      name: 'generated_assets_operation_fk',
      columns: [t.operationId, t.brandId],
      foreignColumns: [aiOperations.id, aiOperations.brandId],
    }),
  ],
);

export const designs = pgTable(
  'designs',
  {
    id: primaryId(),
    brandId: uuid('brand_id').notNull(),
    postId: uuid('post_id').notNull(),
    captionRevisionId: uuid('caption_revision_id').notNull(),
    document: jsonb('document').$type<DesignDocument>().notNull(),
    draftRevision: integer('draft_revision').notNull().default(1),
  },
  (t) => [
    unique('designs_brand_post_unique').on(t.brandId, t.postId),
    unique('designs_brand_post_id_unique').on(t.brandId, t.postId, t.id),
    foreignKey({
      name: 'designs_post_fk',
      columns: [t.postId, t.brandId],
      foreignColumns: [posts.id, posts.brandId],
    }),
    foreignKey({
      name: 'designs_caption_revision_fk',
      columns: [t.brandId, t.postId, t.captionRevisionId],
      foreignColumns: [
        postCaptionRevisions.brandId,
        postCaptionRevisions.postId,
        postCaptionRevisions.id,
      ],
    }),
    check('designs_draft_revision_check', sql`${t.draftRevision} >= 1`),
  ],
);

/** Snapshots are append-only. Each remembers which exact caption it was designed for. */
export const designVersions = pgTable(
  'design_versions',
  {
    id: primaryId(),
    brandId: uuid('brand_id').notNull(),
    postId: uuid('post_id').notNull(),
    designId: uuid('design_id').notNull(),
    number: integer('number').notNull(),
    document: jsonb('document').$type<DesignDocument>().notNull(),
    captionRevisionId: uuid('caption_revision_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('design_versions_design_number_unique').on(t.designId, t.number),
    foreignKey({
      name: 'design_versions_design_fk',
      columns: [t.brandId, t.postId, t.designId],
      foreignColumns: [designs.brandId, designs.postId, designs.id],
    }),
    foreignKey({
      name: 'design_versions_caption_revision_fk',
      columns: [t.brandId, t.postId, t.captionRevisionId],
      foreignColumns: [
        postCaptionRevisions.brandId,
        postCaptionRevisions.postId,
        postCaptionRevisions.id,
      ],
    }),
    check('design_versions_number_check', sql`${t.number} >= 1`),
  ],
);
