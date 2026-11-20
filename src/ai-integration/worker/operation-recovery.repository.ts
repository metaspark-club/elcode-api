import { Injectable } from '@nestjs/common';
import { and, asc, eq, gt, isNull, lt, notExists, or, sql } from 'drizzle-orm';
import type { DbExecutor, Transaction } from '../../db/db.js';
import { aiOperations, outboxEvents } from '../../db/schema/ai-integration.js';

@Injectable()
export class OperationRecoveryRepository {
  claimRecoverable(limit: number, now: Date, tx: Transaction, afterId?: string) {
    // System reconciliation spans brands. Every returned row retains its brandId for subsequent writes.
    return tx
      .select()
      .from(aiOperations)
      .where(
        and(
          afterId ? gt(aiOperations.id, afterId) : undefined,
          or(
            and(
              eq(aiOperations.state, 'running'),
              or(isNull(aiOperations.leaseExpiresAt), lt(aiOperations.leaseExpiresAt, now)),
            ),
            and(eq(aiOperations.state, 'queued'), lt(aiOperations.deadlineAt, now)),
          ),
        ),
      )
      .orderBy(asc(aiOperations.id))
      .limit(limit)
      .for('update', { skipLocked: true });
  }

  listLostQueueCandidates(
    limit: number,
    now: Date,
    leaseMs: number,
    db: DbExecutor,
    afterId?: string,
  ) {
    // System scan spans brands, carries brandId, and deliberately takes no row locks before Redis calls.
    return db
      .select()
      .from(aiOperations)
      .where(
        and(
          afterId ? gt(aiOperations.id, afterId) : undefined,
          this.lostQueueCondition(db, now, leaseMs),
        ),
      )
      .orderBy(asc(aiOperations.id))
      .limit(limit);
  }

  async claimLostQueueCandidate(
    brandId: string,
    id: string,
    attempts: number,
    now: Date,
    leaseMs: number,
    tx: Transaction,
  ) {
    const identity = and(
      eq(aiOperations.brandId, brandId),
      eq(aiOperations.id, id),
      eq(aiOperations.attempts, attempts),
      eq(aiOperations.state, 'queued'),
    );
    const [locked] = await tx
      .select({ id: aiOperations.id })
      .from(aiOperations)
      .where(identity)
      .limit(1)
      .for('update', { skipLocked: true });
    if (!locked) return;
    // Recheck in a fresh READ COMMITTED statement after acquiring the lock. A competing
    // reaper may have committed a pending outbox row while the lock query was starting.
    const [row] = await tx
      .select()
      .from(aiOperations)
      .where(and(identity, this.lostQueueCondition(tx, now, leaseMs)))
      .limit(1);
    return row;
  }

  private lostQueueCondition(db: DbExecutor, now: Date, leaseMs: number) {
    return and(
      eq(aiOperations.state, 'queued'),
      gt(aiOperations.deadlineAt, now),
      notExists(
        db
          .select({ id: outboxEvents.id })
          .from(outboxEvents)
          .where(
            and(
              eq(outboxEvents.brandId, aiOperations.brandId),
              eq(outboxEvents.operationId, aiOperations.id),
              eq(outboxEvents.state, 'pending'),
            ),
          ),
      ),
      sql`coalesce(${aiOperations.nextAttemptAt}, ${aiOperations.updatedAt}) < ${new Date(now.getTime() - leaseMs)}`,
    );
  }
}
