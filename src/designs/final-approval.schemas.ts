import { z } from 'zod';
import { uuid } from '../ai-integration/operations.schemas.js';

const tag = z
  .string()
  .refine((value) => {
    const length = Array.from(value).length;
    return length >= 1 && length <= 40 && !value.includes('\0') && !/[\uD800-\uDFFF]/u.test(value);
  })
  .meta({ minLength: 1, maxLength: 40 });

export const finalApprovalBody = z.strictObject({
  version_number: z.number().int().min(1).max(2_147_483_647),
  caption_revision_id: uuid,
  caption_checked: z.literal(true),
  design_checked: z.literal(true),
  acknowledged_layer_ids: z.array(z.string()),
  tags: z.array(tag).max(10),
});

export type FinalApprovalBody = z.infer<typeof finalApprovalBody>;
