import { z } from 'zod';
import { uuid } from '../ai-integration/operations.schemas.js';
import { maxConflictStatements } from './conflict-detection.rules.js';
import { factsPath } from './facts.schemas.js';

export const conflictsPath = factsPath;
export const conflictPath = conflictsPath.extend({ conflictId: uuid });
export const dismissConflictBody = z.strictObject({ expected_revision: z.number().int().min(1) });
export const resolveConflictBody = dismissConflictBody.extend({
  kept_statement_ids: z.array(uuid).min(1).max(maxConflictStatements).meta({ uniqueItems: true }),
  note: z
    .string()
    .trim()
    .min(1)
    .refine((text) => !text.includes('\u0000'))
    .meta({ pattern: '^(?=[\\s\\S]*\\S)[^\\u0000]+$' })
    .describe('Required when keeping multiple statements.')
    .optional(),
});
