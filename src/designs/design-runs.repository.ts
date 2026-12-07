import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq } from 'drizzle-orm';
import { DATABASE } from '../db/db.js';
import type { Db, DbExecutor } from '../db/db.js';
import { postDesignRuns } from '../db/schema/designs.js';

@Injectable()
export class DesignRunsRepository {
  constructor(@Inject(DATABASE) private readonly db: Db) {}

  async latest(brandId: string, postId: string, db: DbExecutor = this.db) {
    const [run] = await db
      .select()
      .from(postDesignRuns)
      .where(and(eq(postDesignRuns.brandId, brandId), eq(postDesignRuns.postId, postId)))
      .orderBy(desc(postDesignRuns.id))
      .limit(1);
    return run;
  }

  async byOperation(brandId: string, operationId: string, db: DbExecutor) {
    const [run] = await db
      .select()
      .from(postDesignRuns)
      .where(and(eq(postDesignRuns.brandId, brandId), eq(postDesignRuns.operationId, operationId)));
    return run;
  }

  async insert(run: typeof postDesignRuns.$inferInsert, db: DbExecutor) {
    await db.insert(postDesignRuns).values(run);
  }
}
