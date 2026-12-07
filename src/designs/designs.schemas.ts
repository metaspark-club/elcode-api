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

const assetIdPattern = /^asset_[a-z0-9][a-z0-9_-]*$/;
const assetIdentifier = z.string().regex(assetIdPattern);
export const generateVisualBody = z.strictObject({
  background_mode: z.enum(['generate', 'asset', 'solid']).default('generate'),
  template_preference: z.string().regex(/^\S+$/).optional(),
  selected_asset_ids: z
    .array(assetIdentifier)
    .refine((ids) => new Set(ids).size === ids.length)
    .meta({ uniqueItems: true })
    .default([]),
});
export type GenerateVisualBody = z.infer<typeof generateVisualBody>;

export const designAssetsQuery = z.strictObject({
  ids: z
    .string()
    .regex(/^[^,\s]+(?:,[^,\s]+){0,49}$/)
    .describe('Comma-separated design asset IDs, up to 50.')
    .transform((ids) => [...new Set(ids.split(','))].filter((id) => assetIdPattern.test(id))),
});
