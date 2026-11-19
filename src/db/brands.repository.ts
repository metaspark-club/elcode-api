import { Inject, Injectable } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { DATABASE } from './db.js';
import type { Db, DbExecutor } from './db.js';
import { brands } from './schema/brands.js';
import { PersistenceNotFoundError } from '../common/errors/persistence.errors.js';
@Injectable()
export class BrandsRepository {
  constructor(@Inject(DATABASE) private readonly db: Db) {}
  async insert(
    brandId: string,
    data: Pick<typeof brands.$inferInsert, 'slug' | 'name'>,
    db: DbExecutor = this.db,
  ) {
    const [row] = await db
      .insert(brands)
      .values({ ...data, id: brandId })
      .returning();
    if (!row) throw new PersistenceNotFoundError();
    return row;
  }
  async getById(brandId: string, id: string, db: DbExecutor = this.db) {
    const [row] = await db
      .select()
      .from(brands)
      .where(and(eq(brands.id, id), eq(brands.id, brandId)));
    return row;
  }
}
