import { z } from 'zod';
import { uuid } from '../ai-integration/operations.schemas.js';
import { conditionDecisions, evidenceStatuses } from './evidence-review.rules.js';
import { publicUses } from './facts.rules.js';
import { createFactBody, expectedRevision, factsPath } from './facts.schemas.js';

export const evidencePath = factsPath.extend({ evidenceId: uuid });
export const evidenceQuery = z.strictObject({
  status: z
    .enum(evidenceStatuses)
    .optional()
    .describe(
      'Defaults to active proposed evidence and confirmed evidence. Archived proposed evidence is available on its source revision.',
    ),
  file: uuid.optional().describe('Restrict the list to this source file UUID.'),
  after: uuid.optional().describe('Pass the previous page’s next_cursor to continue in ID order.'),
  limit: z
    .string()
    .regex(/^(?:[1-9][0-9]?|100)$/)
    .optional()
    .describe('Page size from 1 to 100. Defaults to 25.'),
});

export const evidenceDecisionBody = z.strictObject({
  expected_revision: expectedRevision,
  reviewed_by: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .refine((value) => !/\p{Cc}/u.test(value))
    .optional()
    .describe(
      'Optional self-reported reviewer name. The unauthenticated pilot otherwise records pilot_user.',
    ),
});

export const confirmEvidenceBody = evidenceDecisionBody
  .extend(createFactBody.omit({ linked_fields: true }).required({ support_level: true }).shape)
  .extend({
    condition_decision: z
      .enum(conditionDecisions)
      .optional()
      .describe(
        'Required for a detected condition when public use is yes or no condition is supplied.',
      ),
    public_use: z
      .enum(publicUses)
      .describe('Choose explicitly. The suggested default is internal.'),
  });
