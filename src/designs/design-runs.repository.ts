import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, inArray } from 'drizzle-orm';
import { DATABASE } from '../db/db.js';
import type { Db, DbExecutor } from '../db/db.js';
import { aiOperations } from '../db/schema/ai-integration.js';
import { postDesignRuns } from '../db/schema/designs.js';
import { designAiTypes } from './design-ai.rules.js';
import { generateVisualDraft } from './visual-draft.rules.js';

@Injectable()
export class DesignRunsRepository {
  constructor(@Inject(DATABASE) private readonly db: Db) {}

  async latest(
    brandId: string,
    postId: string,
    db: DbExecutor = this.db,
    scope: 'visual' | 'edit' | 'all' = 'visual',
  ) {
    const types =
      scope === 'visual' ? ([generateVisualDraft] as const) : Object.values(designAiTypes);
    const [row] = await db
      .select({ run: postDesignRuns, operation: aiOperations })
      .from(postDesignRuns)
      .innerJoin(
        aiOperations,
        and(
          eq(aiOperations.id, postDesignRuns.operationId),
          eq(aiOperations.brandId, postDesignRuns.brandId),
        ),
      )
      .where(
        and(
          eq(postDesignRuns.brandId, brandId),
          eq(postDesignRuns.postId, postId),
          scope === 'all' ? undefined : inArray(aiOperations.type, types),
        ),
      )
      .orderBy(desc(postDesignRuns.id))
      .limit(1);
    return row;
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
