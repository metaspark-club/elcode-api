import { sql } from 'drizzle-orm';
import {
  check,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
  vector,
} from 'drizzle-orm/pg-core';
import { EMBEDDING_DIMENSIONS, embeddingItemTypes } from '../../retrieval/embedding.rules.js';
import { brands } from './brands.js';

/**
 * The current vector of each item (D-22, D-48). It only ranks: whether an item may be used is
 * decided from its own records at every search. A row counts only while `item_revision` is the
 * item's current revision. A null vector records that the revision has no text to embed.
 */
export const itemEmbeddings = pgTable(
  'item_embeddings',
  {
    brandId: uuid('brand_id')
      .notNull()
      .references(() => brands.id),
    itemType: text('item_type', { enum: embeddingItemTypes }).notNull(),
    itemId: uuid('item_id').notNull(),
    itemRevision: integer('item_revision').notNull(),
    /** Hash of the fields sent; the same hash reuses the vector. */
    inputHash: text('input_hash').notNull(),
    embedding: vector('embedding', { dimensions: EMBEDDING_DIMENSIONS }),
    model: text('model'),
    pipelineVersion: text('pipeline_version'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.brandId, t.itemType, t.itemId] }),
    index('item_embeddings_input_hash_idx').on(t.brandId, t.inputHash),
    check(
      'item_embeddings_item_type_check',
      sql`${t.itemType} in ('fact', 'passage', 'photo_description', 'query')`,
    ),
    check('item_embeddings_item_revision_check', sql`${t.itemRevision} >= 1`),
    check(
      'item_embeddings_provenance_check',
      sql`(${t.embedding} is null) = (${t.model} is null) and (${t.embedding} is null) = (${t.pipelineVersion} is null)`,
    ),
  ],
);

export type ItemEmbedding = typeof itemEmbeddings.$inferSelect;
