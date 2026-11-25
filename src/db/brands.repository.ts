import { Inject, Injectable } from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';
import { DATABASE } from './db.js';
import type { Db, DbExecutor, Transaction } from './db.js';
import { brands } from './schema/brands.js';
import {
  DuplicateRecordError,
  PersistenceNotFoundError,
} from '../common/errors/persistence.errors.js';
import { isUniqueViolation } from './database-error.js';
@Injectable()
export class BrandsRepository {
  constructor(@Inject(DATABASE) private readonly db: Db) {}
  // Brands are the root of brand scoping; listing and creating them are the only workspace-wide queries (D-25).
  async list(db: DbExecutor = this.db) {
    return db
      .select()
      .from(brands)
      .orderBy(sql`lower(${brands.name}) COLLATE "C"`, brands.id);
  }
  async create(data: Pick<typeof brands.$inferInsert, 'slug' | 'name'>, db: DbExecutor = this.db) {
    try {
      const [row] = await db.insert(brands).values(data).returning();
      if (!row) throw new PersistenceNotFoundError();
      return row;
    } catch (error) {
      if (isUniqueViolation(error, 'brands_slug_unique')) throw new DuplicateRecordError();
      throw error;
    }
  }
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
  async getRevisionForShare(brandId: string, id: string, tx: Transaction) {
    const [row] = await tx
      .select({ revision: brands.revision })
      .from(brands)
      .where(and(eq(brands.id, id), eq(brands.id, brandId)))
      .for('share');
    return row?.revision;
  }

  async lockForStrategy(brandId: string, tx: Transaction) {
    const [row] = await tx.select().from(brands).where(eq(brands.id, brandId)).for('no key update');
    return row;
  }
}
