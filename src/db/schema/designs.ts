import type { DesignDocument } from '@elcode-org/contracts';
import { sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  integer,
  jsonb,
  pgTable,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { postCaptionRevisions } from './captions.js';
import { primaryId } from './columns.js';
import { posts } from './posts.js';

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
