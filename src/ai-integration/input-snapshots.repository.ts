import { Inject, Injectable } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { DATABASE } from '../db/db.js';
import type { Db, DbExecutor } from '../db/db.js';
import { inputSnapshots } from '../db/schema/ai-integration.js';
import { PersistenceNotFoundError } from '../common/errors/persistence.errors.js';
@Injectable()
export class InputSnapshotsRepository {
  constructor(@Inject(DATABASE) private readonly db: Db) {}
  async insert(
    brandId: string,
    data: Pick<typeof inputSnapshots.$inferInsert, 'input' | 'dependsOn' | 'inputHash'>,
    db: DbExecutor = this.db,
  ) {
    const [row] = await db
      .insert(inputSnapshots)
      .values({ ...data, brandId })
      .returning();
    if (!row) throw new PersistenceNotFoundError();
    return row;
  }
  async getById(brandId: string, id: string, db: DbExecutor = this.db) {
    const [row] = await db
      .select()
      .from(inputSnapshots)
      .where(and(eq(inputSnapshots.id, id), eq(inputSnapshots.brandId, brandId)));
    return row;
  }
}
