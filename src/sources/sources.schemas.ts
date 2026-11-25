import { z } from 'zod';
import { uuid } from '../ai-integration/operations.schemas.js';
import { peopleConsents, usageDecisions } from './source-usage.rules.js';
import { MAX_FILE_BYTES, uploadKinds } from './sources.rules.js';

const maxRevision = 2_147_483_647;
const safeText = z
  .string()
  .regex(/^[^\uD800-\uDFFF]+$/u)
  .refine((value) => !value.includes('\0'));
const name = safeText.trim().min(1).max(255);
const upload = {
  size_bytes: z.number().int().min(1).max(MAX_FILE_BYTES),
  sha256: z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/)
    .transform((value) => value.toLowerCase()),
};

export const sourcesPath = z.object({ brandId: uuid });
export const sourceFilePath = sourcesPath.extend({ fileId: uuid });
export const sourceRevisionPath = sourceFilePath.extend({
  revision: z
    .string()
    .regex(/^[1-9][0-9]{0,9}$/)
    .transform(Number)
    .refine((value) => value <= maxRevision),
});
export const listSourcesQuery = z.strictObject({
  archived: z
    .enum(['true', 'false'])
    .optional()
    .describe('Set to true to list only archived files. Defaults to false.'),
});
export const createSourceBody = z.strictObject({
  name,
  kind: z.enum(uploadKinds),
  original_filename: name.optional().describe('Defaults to the supplied name.'),
  ...upload,
});
export const replaceSourceBody = z.strictObject({
  expected_revision: z
    .number()
    .int()
    .min(1)
    .max(maxRevision)
    .nullable()
    .describe('The current stored revision, or null if none is stored yet.'),
  original_filename: name,
  ...upload,
});
export const replacementTextBody = z.strictObject({
  text: safeText.max(100_000).regex(/\S/u),
});

const usageNote = safeText
  .trim()
  .min(1)
  .meta({ pattern: '^(?=[\\s\\S]*\\S)[^\\u0000\\uD800-\\uDFFF]+$' })
  .nullable()
  .optional();
export const putSourceUsageBody = z.strictObject({
  expected_revision: z
    .number()
    .int()
    .min(1)
    .max(maxRevision)
    .nullable()
    .describe('The usage decision revision, or null to create the first decision.'),
  decision: z.enum(usageDecisions),
  rights_confirmed: z.boolean().describe('Must be true to use a file in posts.'),
  people_present: z
    .boolean()
    .nullable()
    .optional()
    .describe('Defaults to null. A person can explicitly record false to override the AI hint.'),
  people_consent: z
    .enum(peopleConsents)
    .nullable()
    .optional()
    .describe(
      'Defaults to null. Use in posts requires yes if people are present or photo presence is unspecified. Unknown blocks use in posts.',
    ),
  reuse: usageNote.describe('What to reuse. Omit or use null to clear.'),
  avoid: usageNote.describe('What to avoid. Omit or use null to clear.'),
});
export const createNoteBody = replacementTextBody.extend({ name });
