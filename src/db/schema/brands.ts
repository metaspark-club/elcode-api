import { sql } from 'drizzle-orm';
import { check, integer, pgTable, text } from 'drizzle-orm/pg-core';
import { primaryId, timestamps } from './columns.js';
export const brands = pgTable(
  'brands',
  {
    id: primaryId(),
    slug: text('slug').notNull().unique(),
    name: text('name').notNull(),
    // D-19: compared by the freshness check of operations that depend on the brand.
    revision: integer('revision').notNull().default(1),
    ...timestamps(),
  },
  (t) => [check('brands_revision_check', sql`${t.revision} >= 1`)],
);
