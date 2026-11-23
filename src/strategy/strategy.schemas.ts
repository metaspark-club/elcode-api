import { z } from 'zod';
import { uuid } from '../ai-integration/operations.schemas.js';

export const answersPath = z.object({ brandId: uuid });
export const answerPath = z.object({ brandId: uuid, questionId: z.string().min(1).max(8) });
export const saveAnswerBody = z.strictObject({
  expected_revision: z.number().int().min(0),
  decide_later: z.boolean(),
  value: z.record(z.string(), z.unknown()),
});
