import { z } from 'zod';

export const uuid = z.uuid().transform((id) => id.toLowerCase());
export const createBody = z.strictObject({
  type: z.literal('system.echo'),
  input: z
    .unknown()
    .refine((value) => typeof value === 'object' && value !== null && !Array.isArray(value)),
  expected_revision: z.number().int().min(1).optional(),
  request_id: uuid.optional(),
});
export const createPath = z.object({ brandId: uuid });
export const operationPath = z.object({ brandId: uuid, operationId: uuid });
