import { z } from 'zod';
import { uuid } from '../ai-integration/operations.schemas.js';
import { factStatuses, factTypes, publicUses, supportLevels } from './facts.rules.js';

export const factsPath = z.object({ brandId: uuid });
export const factPath = z.object({ brandId: uuid, factId: uuid });
export const factsQuery = z.strictObject({
  status: z.enum(factStatuses).optional().describe('Filter by fact status.'),
  eligible: z
    .literal('true')
    .optional()
    .describe(
      'Return only facts usable in posts today (`eligible_now`): confirmed, not internal, within their inclusive dates (today in the workspace timezone, D-32), not waiting for a re-check, and, when source-backed, from the current revision of an unarchived file marked use_in_posts. Any condition is returned for the content flow to evaluate.',
    ),
});

const text = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((value) => !value.includes('\u0000'));
const statement = text(300);
const type = z.enum(factTypes);
const publicUse = z.enum(publicUses);
const condition = text(200).nullable();
const date = z.iso
  .date()
  .regex(/^(?!0000)/)
  .nullable();
const supportLevel = z.enum(supportLevels);
const linkedFields = z.array(z.string().regex(/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/)).max(20);
export const expectedRevision = z.int32().min(1);

export const createFactBody = z.strictObject({
  statement,
  type,
  public_use: publicUse.optional(),
  condition: condition.optional(),
  valid_from: date.optional(),
  valid_to: date.optional(),
  support_level: supportLevel.optional(),
  linked_fields: linkedFields.optional(),
});
export const updateFactBody = z.strictObject({
  expected_revision: expectedRevision,
  statement,
  type,
  public_use: publicUse,
  condition,
  valid_from: date,
  valid_to: date,
  support_level: supportLevel.optional(),
  linked_fields: linkedFields.optional(),
});
export const factActionBody = z.strictObject({ expected_revision: expectedRevision });
