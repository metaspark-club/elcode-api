import { z } from 'zod';
import { uuid } from '../ai-integration/operations.schemas.js';
import { customerActions } from '../settings/workspace-settings.rules.js';
import { rowId } from '../strategy/question-fields.js';

export const postsPath = z.object({ brandId: uuid });
export const postPath = z.object({ brandId: uuid, postId: uuid });

const packageVersion = z
  .number()
  .int()
  .min(1)
  .describe('The number of a published package version of this brand.');
const reference = (what: string) =>
  rowId.nullable().describe(`The id of a ${what} row in the pinned package version, or null.`);

export const createPostBody = z.strictObject({
  name: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .refine((value) => !value.includes('\u0000')),
  package_version: packageVersion,
});

/** A price the user gives for this post only (D-23); the shape of contracts' `content-price`. */
export const briefPrice = z.strictObject({
  item: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .refine((value) => !value.includes('\u0000')),
  amount: z.number().positive(),
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .describe('ISO 4217 currency code.'),
});

/** A complete brief: every field is sent, so a save never keeps a value the user didn't see. */
export const saveBriefBody = z.strictObject({
  expected_revision: z.number().int().min(1),
  package_version: packageVersion,
  objective_id: reference('4.1 objective'),
  segment_id: reference('3.1 audience group'),
  pillar_id: reference('7.1 pillar'),
  campaign_id: reference('7.2 campaign'),
  cta_id: reference('4.5 CTA'),
  customer_action: z.enum(customerActions),
  prices: z.array(briefPrice).max(20),
});
