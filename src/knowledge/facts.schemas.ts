import { z } from 'zod';
import { uuid } from '../ai-integration/operations.schemas.js';
import { factStatuses, factTypes, publicUses, supportLevels } from './facts.rules.js';

export const factsPath = z.object({ brandId: uuid });
export const factPath = factsPath.extend({ factId: uuid });
export const factsQuery = z.strictObject({
  status: z.enum(factStatuses).optional().describe('Filter by fact status.'),
  eligible: z
    .literal('true')
    .optional()
    .describe(
      'Return date-valid candidates that do not need re-checking. Source-backed facts require the current revision of an unarchived file marked use_in_posts. Dates are inclusive and compared in UTC. The response includes any condition for the content flow to evaluate.',
    ),
});

const text = z
  .string()
  .trim()
  .min(1)
  .refine((value) => !value.includes('\u0000'))
  .meta({ pattern: '^(?=[\\s\\S]*\\S)[^\\u0000]+$' });
const calendarDate = z.iso.date().regex(/^(?!0000)/);
export const usageDetails = {
  condition: text.nullable().optional(),
  valid_from: calendarDate.nullable().optional(),
  valid_to: calendarDate.nullable().optional(),
};
export const expectedRevision = z.int32().min(1);

export const createFactBody = z.strictObject({
  statement: text,
  type: z.enum(factTypes),
  support_level: z.enum(supportLevels).optional(),
  linked_fields: z.array(z.string().regex(/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/)).optional(),
  ...usageDetails,
});

export const patchFactBody = createFactBody
  .partial()
  .extend({ expected_revision: expectedRevision, public_use: z.enum(publicUses).optional() })
  .refine((value) => Object.keys(value).length > 1)
  .meta({ minProperties: 2 });

export const confirmFactBody = z.strictObject({
  expected_revision: expectedRevision,
  public_use: z.enum(publicUses),
  ...usageDetails,
});
