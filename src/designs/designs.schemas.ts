import { z } from 'zod';
import { postPath } from '../content/posts.schemas.js';

export const designVersionPath = postPath.extend({
  number: z
    .string()
    .regex(/^[1-9][0-9]{0,9}$/)
    .transform(Number)
    .refine((value) => value <= 2_147_483_647),
});

export const designRevisionBody = z.strictObject({
  expected_revision: z.number().int().min(1).describe('The current design draft revision.'),
});

export const saveDesignDraftBody = designRevisionBody.extend({
  document: z.looseObject({}),
});
