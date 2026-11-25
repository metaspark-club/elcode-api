import { z } from 'zod';
import { uuid } from '../ai-integration/operations.schemas.js';

export const strategyExport = {
  mediaType: 'text/markdown',
  disposition: 'attachment; filename="brand-strategy.md"',
} as const;

export const answersPath = z.object({ brandId: uuid });
export const answerPath = z.object({ brandId: uuid, questionId: z.string().min(1).max(8) });
export const sectionPath = z.object({ brandId: uuid, sectionId: z.string().min(1).max(16) });
export const versionPath = z.object({
  brandId: uuid,
  versionNumber: z
    .string()
    .regex(/^[1-9][0-9]{0,5}$/)
    .transform(Number),
});
export const reviewBody = z.strictObject({
  answer_revisions: z.record(z.string().min(1).max(8), z.number().int().min(0)),
});
export const publishBody = z.strictObject({ expected_version: z.number().int().min(0) });
export const saveAnswerBody = z.strictObject({
  expected_revision: z.number().int().min(0),
  decide_later: z.boolean(),
  suggestion_id: uuid.optional().describe('An open suggestion used for this edited answer.'),
  value: z.record(z.string(), z.unknown()),
});
export const suggestionPath = answersPath.extend({ suggestionId: uuid });
export const generateSuggestionsBody = z.strictObject({
  section_id: z
    .string()
    .min(1)
    .max(16)
    .optional()
    .describe('Section ID, including basics. Omit for the whole package.'),
});
export const acceptSuggestionBody = z.strictObject({ expected_revision: z.number().int().min(0) });
