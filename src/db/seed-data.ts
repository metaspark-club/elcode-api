import type { Db } from './db.js';
import { brands } from './schema/brands.js';
export const EL_OS_BRAND_ID = '019a8f00-0000-7000-8000-000000000001';
export async function seedDatabase(db: Db): Promise<void> {
  await db
    .insert(brands)
    .values({ id: EL_OS_BRAND_ID, slug: 'el-os', name: 'EL-OS' })
    .onConflictDoNothing({ target: brands.id });
}
