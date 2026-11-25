import { Inject, Injectable } from '@nestjs/common';
import { and, eq, asc } from 'drizzle-orm';
import { DATABASE } from '../db/db.js';
import type { Db, DbExecutor } from '../db/db.js';
import { aiProposals } from '../db/schema/ai-integration.js';
import {
  InvalidStateTransitionError,
  PersistenceNotFoundError,
} from '../common/errors/persistence.errors.js';
import { assertProposalTransition } from './state-machines.js';
import type { ProposalState } from './state-machines.js';
@Injectable()
export class ProposalsRepository {
  constructor(@Inject(DATABASE) private readonly db: Db) {}
  async insert(
    brandId: string,
    data: Pick<typeof aiProposals.$inferInsert, 'operationId' | 'output' | 'provenance' | 'state'>,
    db: DbExecutor = this.db,
  ) {
    const [row] = await db
      .insert(aiProposals)
      .values({ ...data, brandId })
      .returning();
    if (!row) throw new PersistenceNotFoundError();
    return row;
  }
  async getById(brandId: string, id: string, db: DbExecutor = this.db) {
    const [row] = await db
      .select()
      .from(aiProposals)
      .where(and(eq(aiProposals.id, id), eq(aiProposals.brandId, brandId)));
    return row;
  }
  async listForOperation(brandId: string, operationId: string, db: DbExecutor = this.db) {
    return db
      .select()
      .from(aiProposals)
      .where(and(eq(aiProposals.operationId, operationId), eq(aiProposals.brandId, brandId)))
      .orderBy(asc(aiProposals.createdAt), asc(aiProposals.id));
  }
  async transition(
    brandId: string,
    id: string,
    from: ProposalState,
    to: ProposalState,
    db: DbExecutor = this.db,
  ) {
    assertProposalTransition(from, to);
    const now = new Date();
    const [row] = await db
      .update(aiProposals)
      .set({
        state: to,
        updatedAt: now,
        ...(to === 'applied' || to === 'rejected' ? { decidedAt: now } : {}),
      })
      .where(
        and(eq(aiProposals.id, id), eq(aiProposals.brandId, brandId), eq(aiProposals.state, from)),
      )
      .returning();
    if (!row) throw new InvalidStateTransitionError();
    return row;
  }
}
