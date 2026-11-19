import { pgTable, text } from 'drizzle-orm/pg-core';
import { primaryId, timestamps } from './columns.js';
export const brands = pgTable('brands', {
  id: primaryId(),
  slug: text('slug').notNull().unique(),
  name: text('name').notNull(),
  ...timestamps(),
});
