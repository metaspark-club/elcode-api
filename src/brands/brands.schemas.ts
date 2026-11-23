import { z } from 'zod';

export const BRAND_NAME_MAX_LENGTH = 80;
export const createBrandBody = z.strictObject({
  name: z.string().trim().min(1).max(BRAND_NAME_MAX_LENGTH),
});
