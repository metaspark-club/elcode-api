import { z } from 'zod';

export const generateCaptionsBody = z.strictObject({
  expected_brief_revision: z.number().int().min(1),
  instructions: z
    .string()
    .trim()
    .min(1)
    .max(1000)
    .refine((value) => !value.includes('\u0000'))
    .optional(),
});

const expectedRevision = z
  .number()
  .int()
  .min(0)
  .describe('The caption revision this change started from; 0 when there is none.');

export const saveCaptionBody = z.strictObject({
  expected_revision: expectedRevision,
  text: z
    .string()
    .trim()
    .min(1)
    .max(2200)
    .refine((value) => !value.includes('\u0000')),
});

export const approveCaptionBody = z.strictObject({ expected_revision: expectedRevision });
