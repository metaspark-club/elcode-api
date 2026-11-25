import { z } from 'zod';
import { uuid } from '../ai-integration/operations.schemas.js';
import { factTypes, publicUses } from './fact.rules.js';

export const factsPath = z.object({ brandId: uuid });
export const factPath = z.object({ brandId: uuid, factId: uuid });
const statement = z.string().trim().min(1).max(300);
const type = z.enum(factTypes);
const publicUse = z.enum(publicUses);
const condition = z.string().trim().min(1).max(200).nullable();
const date = z.iso.date().nullable();
export const createFactBody = z.strictObject({
  statement,
  type,
  public_use: publicUse.optional(),
  condition: condition.optional(),
  valid_from: date.optional(),
  valid_to: date.optional(),
});
export const updateFactBody = z.strictObject({
  expected_revision: z.number().int().min(1),
  statement,
  type,
  public_use: publicUse,
  condition,
  valid_from: date,
  valid_to: date,
});
export const factActionBody = z.strictObject({ expected_revision: z.number().int().min(1) });
