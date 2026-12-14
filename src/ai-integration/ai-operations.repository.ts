import { Inject, Injectable } from '@nestjs/common';
import { and, asc, eq, inArray, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import { DATABASE } from '../db/db.js';
import { APP_CONFIG } from '../config/config.js';
import type { AppConfig } from '../config/config.js';
import type { Db, DbExecutor, Transaction } from '../db/db.js';
import { aiOperations } from '../db/schema/ai-integration.js';
import {
  InvalidStateTransitionError,
  PersistenceNotFoundError,
} from '../common/errors/persistence.errors.js';
import { assertOperationTransition } from './state-machines.js';
import type { OperationState, OperationStep } from './state-machines.js';
export type AiOperation = typeof aiOperations.$inferSelect;
export type OperationInsert = Pick<
  typeof aiOperations.$inferInsert,
  'type' | 'requestId' | 'snapshotId' | 'inputHash' | 'deadlineAt' | 'nextAttemptAt'
>;
export interface TransitionDetails {
  expectedAttempts?: number;
  nextAttemptAt?: Date;
  failureCode?: string;
  failureReason?: string;
}
@Injectable()
export class AiOperationsRepository {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: Pick<AppConfig, 'OPERATION_LEASE_MS'>,
  ) {}
  async insert(brandId: string, data: OperationInsert, db: DbExecutor = this.db) {
    const [row] = await db
      .insert(aiOperations)
      .values({ ...data, brandId })
      .returning();
    if (!row) throw new PersistenceNotFoundError();
    return row;
  }
  async getById(brandId: string, id: string, db: DbExecutor = this.db) {
    const [row] = await db
      .select()
      .from(aiOperations)
      .where(and(eq(aiOperations.id, id), eq(aiOperations.brandId, brandId)));
    return row;
  }
  async getByRequestId(brandId: string, requestId: string, db: DbExecutor = this.db) {
    const [row] = await db
      .select()
      .from(aiOperations)
      .where(and(eq(aiOperations.requestId, requestId), eq(aiOperations.brandId, brandId)));
    return row;
  }
  async getForUpdate(brandId: string, id: string, tx: Transaction) {
    const [row] = await tx
      .select()
      .from(aiOperations)
      .where(and(eq(aiOperations.id, id), eq(aiOperations.brandId, brandId)))
      .for('update');
    return row;
  }
  async saveRunningStep(
    brandId: string,
    id: string,
    progress:
      { step: 'submitted'; aiOperationId: string } | { step: Exclude<OperationStep, 'submitted'> },
    expectedAttempts?: number,
  ) {
    const [row] = await this.db
      .update(aiOperations)
      .set({ ...progress, updatedAt: new Date() })
      .where(
        and(
          eq(aiOperations.id, id),
          eq(aiOperations.brandId, brandId),
          eq(aiOperations.state, 'running'),
          expectedAttempts === undefined ? undefined : eq(aiOperations.attempts, expectedAttempts),
        ),
      )
      .returning();
    if (!row) throw new InvalidStateTransitionError();
    return row;
  }
  async renewLease(brandId: string, id: string, attempts: number, until: Date) {
    const rows = await this.db
      .update(aiOperations)
      .set({ leaseExpiresAt: until })
      .where(
        and(
          eq(aiOperations.brandId, brandId),
          eq(aiOperations.id, id),
          eq(aiOperations.state, 'running'),
          eq(aiOperations.attempts, attempts),
        ),
      )
      .returning({ id: aiOperations.id });
    return rows.length > 0;
  }
  releaseLease(brandId: string, id: string, attempts: number) {
    return this.renewLease(brandId, id, attempts, new Date());
  }
  async transition(
    brandId: string,
    id: string,
    from: OperationState,
    to: OperationState,
    details: TransitionDetails = {},
    db: DbExecutor = this.db,
  ) {
    assertOperationTransition(from, to);
    if (
      to === 'queued' &&
      (!details.nextAttemptAt || !Number.isFinite(details.nextAttemptAt.getTime()))
    )
      throw new InvalidStateTransitionError();
    if (to === 'failed' && (!details.failureCode?.trim() || !details.failureReason?.trim()))
      throw new InvalidStateTransitionError();
    const now = new Date();
    const [row] = await db
      .update(aiOperations)
      .set({
        state: to,
        updatedAt: now,
        leaseExpiresAt:
          to === 'running' ? new Date(now.getTime() + this.config.OPERATION_LEASE_MS) : null,
        ...(to === 'running'
          ? {
              attempts: sql`${aiOperations.attempts} + 1`,
              startedAt: now,
              firstStartedAt: sql`coalesce(${aiOperations.firstStartedAt}, ${now})`,
              nextAttemptAt: null,
            }
          : {}),
        ...(to === 'queued' ? { nextAttemptAt: details.nextAttemptAt, startedAt: null } : {}),
        ...(to === 'failed'
          ? { failureCode: details.failureCode, failureReason: details.failureReason }
          : {}),
        ...(['succeeded', 'failed', 'cancelled'].includes(to) ? { finishedAt: now } : {}),
      })
      .where(
        and(
          eq(aiOperations.id, id),
          eq(aiOperations.brandId, brandId),
          eq(aiOperations.state, from),
          details.expectedAttempts === undefined
            ? undefined
            : eq(aiOperations.attempts, details.expectedAttempts),
        ),
      )
      .returning();
    if (!row) throw new InvalidStateTransitionError();
    return row;
  }
  /**
   * Marks up to `limit` finished operations whose finish line hasn't been logged (D-49) and returns
   * them. A system scan across brands, like the reaper's; each row keeps its brandId. An operation
   * without usage waits `usageWaitMs` after finishing, because a cancel reply brings its usage
   * only after the operation is already cancelled or timed out.
   */
  claimUnloggedFinishes(limit: number, usageWaitMs: number, tx: Transaction) {
    const candidates = tx
      .select({ id: aiOperations.id })
      .from(aiOperations)
      .where(
        and(
          isNull(aiOperations.finishLoggedAt),
          inArray(aiOperations.state, ['succeeded', 'failed', 'cancelled']),
          or(
            isNotNull(aiOperations.aiDurationMs),
            lt(aiOperations.finishedAt, new Date(Date.now() - usageWaitMs)),
          ),
        ),
      )
      .orderBy(asc(aiOperations.id))
      .limit(limit)
      .for('update', { skipLocked: true });
    return tx
      .update(aiOperations)
      .set({ finishLoggedAt: new Date() })
      .where(inArray(aiOperations.id, candidates))
      .returning();
  }
}
