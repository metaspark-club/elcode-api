import { Inject, Injectable } from '@nestjs/common';
import { and, eq, asc } from 'drizzle-orm';
import { DATABASE } from '../db/db.js';
import type { Db, DbExecutor } from '../db/db.js';
import { outboxEvents } from '../db/schema/ai-integration.js';
import {
  InvalidStateTransitionError,
  PersistenceNotFoundError,
} from '../common/errors/persistence.errors.js';
import { assertOutboxTransition } from './state-machines.js';
import type { OutboxState } from './state-machines.js';
@Injectable()
export class OutboxRepository {
  constructor(@Inject(DATABASE) private readonly db: Db) {}
  async insert(
    brandId: string,
    data: Pick<typeof outboxEvents.$inferInsert, 'operationId'>,
    db: DbExecutor = this.db,
  ) {
    const [row] = await db
      .insert(outboxEvents)
      .values({ ...data, brandId })
      .returning();
    if (!row) throw new PersistenceNotFoundError();
    return row;
  }
  async getById(brandId: string, id: string, db: DbExecutor = this.db) {
    const [row] = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.id, id), eq(outboxEvents.brandId, brandId)));
    return row;
  }
  async listForOperation(brandId: string, operationId: string, db: DbExecutor = this.db) {
    return db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.operationId, operationId), eq(outboxEvents.brandId, brandId)))
      .orderBy(asc(outboxEvents.dispatchSequence));
  }
  async transition(
    brandId: string,
    id: string,
    from: OutboxState,
    to: OutboxState,
    db: DbExecutor = this.db,
  ) {
    assertOutboxTransition(from, to);
    const now = new Date();
    const [row] = await db
      .update(outboxEvents)
      .set({ state: to, updatedAt: now, dispatchedAt: now })
      .where(
        and(
          eq(outboxEvents.id, id),
          eq(outboxEvents.brandId, brandId),
          eq(outboxEvents.state, from),
        ),
      )
      .returning();
    if (!row) throw new InvalidStateTransitionError();
    return row;
  }
}
