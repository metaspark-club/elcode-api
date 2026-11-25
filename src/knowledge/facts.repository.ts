import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, inArray, max } from 'drizzle-orm';
import {
  PersistenceNotFoundError,
  RevisionConflictError,
} from '../common/errors/persistence.errors.js';
import { isUniqueViolation } from '../db/database-error.js';
import { DATABASE } from '../db/db.js';
import type { Db, DbExecutor } from '../db/db.js';
import { facts, factRevisions } from '../db/schema/knowledge.js';
import type { FactContent, FactStatus } from './fact.rules.js';

@Injectable()
export class FactsRepository {
  constructor(@Inject(DATABASE) private readonly db: Db) {}
  listCurrent(brandId: string, db: DbExecutor = this.db) {
    return db
      .selectDistinctOn([factRevisions.factId])
      .from(factRevisions)
      .where(eq(factRevisions.brandId, brandId))
      .orderBy(factRevisions.factId, desc(factRevisions.revision));
  }
  async getCurrent(brandId: string, factId: string, db: DbExecutor = this.db) {
    const [row] = await db
      .select()
      .from(factRevisions)
      .where(and(eq(factRevisions.brandId, brandId), eq(factRevisions.factId, factId)))
      .orderBy(desc(factRevisions.revision))
      .limit(1);
    return row;
  }
  create(brandId: string, content: FactContent, db: DbExecutor = this.db) {
    return db.transaction(async (tx) => {
      const [fact] = await tx.insert(facts).values({ brandId }).returning();
      if (!fact) throw new PersistenceNotFoundError();
      const [row] = await tx
        .insert(factRevisions)
        .values({ brandId, factId: fact.id, revision: 1, status: 'unconfirmed', ...content })
        .returning();
      if (!row) throw new PersistenceNotFoundError();
      return row;
    });
  }
  async append(
    brandId: string,
    factId: string,
    data: { expectedRevision: number; status: FactStatus; content: FactContent },
    db: DbExecutor = this.db,
  ) {
    try {
      return await db.transaction(async (tx) => {
        const [current] = await tx
          .select({ revision: max(factRevisions.revision) })
          .from(factRevisions)
          .where(and(eq(factRevisions.brandId, brandId), eq(factRevisions.factId, factId)));
        if (current?.revision == null) throw new PersistenceNotFoundError();
        if (current.revision !== data.expectedRevision) throw new RevisionConflictError();
        const [row] = await tx
          .insert(factRevisions)
          .values({
            brandId,
            factId,
            revision: data.expectedRevision + 1,
            status: data.status,
            ...data.content,
          })
          .returning();
        if (!row) throw new PersistenceNotFoundError();
        return row;
      });
    } catch (error) {
      if (isUniqueViolation(error, 'fact_revisions_fact_revision_unique'))
        throw new RevisionConflictError();
      throw error;
    }
  }
  async existingIds(
    brandId: string,
    ids: readonly string[],
    db: DbExecutor = this.db,
  ): Promise<Set<string>> {
    if (!ids.length) return new Set();
    const rows = await db
      .select({ id: facts.id })
      .from(facts)
      .where(and(eq(facts.brandId, brandId), inArray(facts.id, ids)));
    return new Set(rows.map((row) => row.id));
  }
}
