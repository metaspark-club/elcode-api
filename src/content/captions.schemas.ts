import { z } from 'zod';
import { uuid } from '../ai-integration/operations.schemas.js';

const plainText = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((value) => !value.includes('\u0000'));

export const generateCaptionsBody = z.strictObject({
  expected_brief_revision: z.number().int().min(1),
  instructions: plainText(1000).optional(),
});

const expectedRevision = z
  .number()
  .int()
  .min(0)
  .describe('The caption revision this change started from; 0 when there is none.');

export const saveCaptionBody = z.strictObject({
  expected_revision: expectedRevision,
  text: plainText(2200),
  candidate: z
    .strictObject({ operation_id: uuid, candidate_id: z.string().min(1).max(200) })
    .optional()
    .describe('The generated candidate this text started from, so the caption keeps its facts.'),
});

export const approveCaptionBody = z.strictObject({ expected_revision: expectedRevision });

const savedRevision = z
  .number()
  .int()
  .min(1)
  .describe('The caption revision this request is for: the latest one.');

export const rewriteCaptionBody = z.strictObject({
  expected_revision: savedRevision,
  field_role: z.enum(['hook', 'cta']),
  // Not trimmed: it must match the saved caption exactly.
  current_text: z
    .string()
    .max(2200)
    .refine((value) => value.trim().length > 0 && !value.includes('\u0000'))
    .describe('The exact text of the field, as it appears once in the saved caption.'),
  comment: plainText(1000),
});

export const applyRewriteBody = z.strictObject({
  expected_revision: savedRevision,
  option: z.number().int().min(0).max(2).describe('The option to apply, counted from 0.'),
});

export const rewritePath = z.object({ brandId: uuid, postId: uuid, rewriteId: uuid });
