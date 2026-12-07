import { z } from 'zod';
import { createPostBody } from '../content/posts.schemas.js';

const searchText = z
  .string()
  .refine((value) => !value.includes('\u0000') && !/[\uD800-\uDFFF]/u.test(value));

export const libraryQuery = z.strictObject({
  q: searchText.optional().describe('Case-insensitive substring of the post name or any tag.'),
  tag: searchText.optional().describe('Case-insensitive exact tag.'),
  limit: z
    .string()
    .regex(/^(?:[1-9][0-9]?|100)$/)
    .optional()
    .describe('Page size from 1 to 100. Defaults to 25.'),
  cursor: z
    .string()
    .regex(/^[1-9][0-9]{0,18}$/)
    .refine((value) => value.length < 19 || value <= '9223372036854775807')
    .optional()
    .describe('Pass the previous page’s next_cursor to continue for the same brand.'),
});

export const newLibraryDraftBody = createPostBody.pick({ name: true }).partial();
export type LibraryQuery = z.infer<typeof libraryQuery>;
