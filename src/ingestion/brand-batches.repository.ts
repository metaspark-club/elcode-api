import { Injectable } from '@nestjs/common';
import { and, eq, inArray, isNull, notExists, or, sql } from 'drizzle-orm';
import type { Transaction } from '../db/db.js';
import { ingestionJobs, pendingIngestionBatches } from '../db/schema/ingestion.js';

export type BrandBatch = Pick<
  typeof pendingIngestionBatches.$inferSelect,
  'id' | 'brandId' | 'activityAt' | 'settlementFailures'
>;

@Injectable()
export class BrandBatchesRepository {
  claim(quietMs: number, tx: Transaction) {
    const unsettled = tx
      .select({ id: ingestionJobs.id })
      .from(ingestionJobs)
      .where(
        and(
          eq(ingestionJobs.brandId, pendingIngestionBatches.brandId),
          eq(ingestionJobs.cancelled, false),
          inArray(ingestionJobs.state, ['stored', 'analysing']),
        ),
      );
    // The batch row is also the synchronization point with concurrent ingestion starts.
    return tx
      .select({
        id: pendingIngestionBatches.id,
        brandId: pendingIngestionBatches.brandId,
        activityAt: pendingIngestionBatches.activityAt,
        settlementFailures: pendingIngestionBatches.settlementFailures,
      })
      .from(pendingIngestionBatches)
      .where(
        and(
          sql`${pendingIngestionBatches.activityAt} <= statement_timestamp() - ${quietMs} * interval '1 millisecond'`,
          or(
            isNull(pendingIngestionBatches.nextSettlementAt),
            sql`${pendingIngestionBatches.nextSettlementAt} <= statement_timestamp()`,
          ),
          notExists(unsettled),
        ),
      )
      .orderBy(pendingIngestionBatches.createdAt, pendingIngestionBatches.id)
      .limit(20)
      .for('update', { skipLocked: true });
  }

  retry({ id, brandId, settlementFailures }: BrandBatch, delayMs: number, tx: Transaction) {
    return tx
      .update(pendingIngestionBatches)
      .set({
        settlementFailures: settlementFailures + 1,
        nextSettlementAt: sql`statement_timestamp() + ${delayMs} * interval '1 millisecond'`,
      })
      .where(and(eq(pendingIngestionBatches.brandId, brandId), eq(pendingIngestionBatches.id, id)));
  }

  consume({ id, brandId }: BrandBatch, tx: Transaction) {
    return tx
      .delete(pendingIngestionBatches)
      .where(and(eq(pendingIngestionBatches.brandId, brandId), eq(pendingIngestionBatches.id, id)));
  }
}
