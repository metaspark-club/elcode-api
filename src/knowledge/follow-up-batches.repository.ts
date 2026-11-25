import { Inject, Injectable } from '@nestjs/common';
import { and, eq, lte, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { DATABASE } from '../db/db.js';
import type { Db, Transaction } from '../db/db.js';
import { followUpBatches } from '../db/schema/follow-up-questions.js';

@Injectable()
export class FollowUpBatchesRepository {
  constructor(@Inject(DATABASE) private readonly db: Db) {}

  schedule(brandId: string, tx: Transaction, scheduledAt: Date | SQL = sql`clock_timestamp()`) {
    return tx
      .insert(followUpBatches)
      .values({ brandId, scheduledAt })
      .onConflictDoUpdate({ target: followUpBatches.brandId, set: { scheduledAt } });
  }

  pending(cutoff: Date) {
    // Workspace-wide discovery. Each batch is checked and consumed under its brand's lock.
    return this.db
      .select({ brandId: followUpBatches.brandId })
      .from(followUpBatches)
      .where(lte(followUpBatches.scheduledAt, cutoff))
      .orderBy(followUpBatches.scheduledAt, followUpBatches.brandId);
  }

  async lock(brandId: string, cutoff: Date, tx: Transaction) {
    const [row] = await tx
      .select({ brandId: followUpBatches.brandId })
      .from(followUpBatches)
      .where(and(eq(followUpBatches.brandId, brandId), lte(followUpBatches.scheduledAt, cutoff)))
      .for('update', { skipLocked: true });
    return row;
  }

  consume(brandId: string, tx: Transaction) {
    return tx.delete(followUpBatches).where(eq(followUpBatches.brandId, brandId));
  }
}
