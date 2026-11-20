import { Inject, Injectable } from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';
import { DATABASE } from '../db/db.js';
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
  'type' | 'requestId' | 'snapshotId' | 'inputHash' | 'deadlineAt'
>;
export interface TransitionDetails {
  nextAttemptAt?: Date;
  failureCode?: string;
  failureReason?: string;
}
@Injectable()
export class AiOperationsRepository {
  constructor(@Inject(DATABASE) private readonly db: Db) {}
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
  ) {
    const [row] = await this.db
      .update(aiOperations)
      .set({ ...progress, updatedAt: new Date() })
      .where(
        and(
          eq(aiOperations.id, id),
          eq(aiOperations.brandId, brandId),
          eq(aiOperations.state, 'running'),
        ),
      )
      .returning();
    if (!row) throw new InvalidStateTransitionError();
    return row;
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
        ...(to === 'running'
          ? { attempts: sql`${aiOperations.attempts} + 1`, startedAt: now, nextAttemptAt: null }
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
        ),
      )
      .returning();
    if (!row) throw new InvalidStateTransitionError();
    return row;
  }
}
