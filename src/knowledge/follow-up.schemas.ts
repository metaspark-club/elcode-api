import { z } from 'zod';
import { uuid } from '../ai-integration/operations.schemas.js';

export const followUpPath = z.object({ brandId: uuid });
export const followUpItemPath = followUpPath.extend({ followUpId: uuid });
const revision = z.number().int().min(1).max(2_147_483_647);
export const dismissFollowUpBody = z.strictObject({ expected_revision: revision });
export const answerFollowUpBody = dismissFollowUpBody.extend({
  value: z
    .record(z.string(), z.unknown())
    .describe(
      'Values for the follow-up field keys, in the strategy question’s existing answer format.',
    ),
});
