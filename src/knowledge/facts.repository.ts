import { Inject, Injectable } from '@nestjs/common';
import { and, eq, exists, getTableColumns, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import { PersistenceNotFoundError } from '../common/errors/persistence.errors.js';
import { DATABASE } from '../db/db.js';
import type { Db, DbExecutor, Transaction } from '../db/db.js';
import { factConflicts } from '../db/schema/fact-conflicts.js';
import { facts } from '../db/schema/facts.js';
import { sourceUsageDecisions } from '../db/schema/source-usage.js';
import { sourceFiles, sourceRevisions } from '../db/schema/sources.js';
import {
  fileForRevision,
  sourceAllowsPostFacts,
  usageForRevision,
} from '../sources/sources.repository.js';
import type { FactStatus } from './facts.rules.js';

type FactInsert = typeof facts.$inferInsert;
const displayedFact = {
  ...getTableColumns(facts),
  inConflict: sql<boolean>`exists (
    select 1 from ${factConflicts} as conflict
    where conflict.brand_id = "facts"."brand_id"
      and conflict.status = 'open'
      and conflict.statements @> jsonb_build_array(jsonb_build_object('kind', 'fact', 'id', "facts"."id"::text))
  )`,
};
type EditableFact = Pick<
  FactInsert,
  | 'statement'
  | 'type'
  | 'status'
  | 'publicUse'
  | 'condition'
  | 'validFrom'
  | 'validTo'
  | 'supportLevel'
  | 'linkedFields'
  | 'needsRecheck'
>;

@Injectable()
export class FactsRepository {
  constructor(@Inject(DATABASE) private readonly db: Db) {}

  async create(
    brandId: string,
    data: Omit<FactInsert, 'brandId' | 'id'>,
    db: DbExecutor = this.db,
  ) {
    const [row] = await db
      .insert(facts)
      .values({ ...data, brandId })
      .returning();
    if (!row) throw new PersistenceNotFoundError();
    return row;
  }

  recheckForFacts(brandId: string, ids: string[], db: DbExecutor) {
    return db
      .select({ id: facts.id, needsRecheck: facts.needsRecheck })
      .from(facts)
      .where(and(eq(facts.brandId, brandId), inArray(facts.id, ids)));
  }

  async flagThroughSourceRevision(
    brandId: string,
    fileId: string,
    revision: number,
    tx: Transaction,
  ) {
    const older = tx
      .select({ id: sql<string>`${sourceRevisions.id}::text` })
      .from(sourceRevisions)
      .where(
        and(
          eq(sourceRevisions.brandId, brandId),
          eq(sourceRevisions.fileId, fileId),
          lte(sourceRevisions.revision, revision),
        ),
      );
    await tx
      .update(facts)
      .set({ needsRecheck: true, revision: sql`${facts.revision} + 1`, updatedAt: sql`now()` })
      .where(
        and(
          eq(facts.brandId, brandId),
          inArray(sql<string>`${facts.sourceLocator}->>'source_revision_id'`, older),
        ),
      );
  }

  list(brandId: string, status?: FactStatus, db: DbExecutor = this.db) {
    return db
      .select()
      .from(facts)
      .where(and(eq(facts.brandId, brandId), status && eq(facts.status, status)))
      .orderBy(facts.id);
  }

  listForDisplay(brandId: string, status?: FactStatus, requireEligibleSource = false) {
    const eligibleSource = this.db
      .select({ id: sourceRevisions.id })
      .from(sourceRevisions)
      .innerJoin(sourceFiles, fileForRevision())
      .innerJoin(sourceUsageDecisions, usageForRevision())
      .where(
        and(
          eq(sourceRevisions.brandId, brandId),
          sql`${sourceRevisions.id}::text = lower(${facts.sourceLocator}->>'source_revision_id')`,
          sourceAllowsPostFacts(),
        ),
      );
    return this.db
      .select(displayedFact)
      .from(facts)
      .where(
        and(
          eq(facts.brandId, brandId),
          status && eq(facts.status, status),
          requireEligibleSource
            ? or(isNull(facts.sourceLocator), exists(eligibleSource))
            : undefined,
        ),
      )
      .orderBy(facts.id);
  }

  async get(brandId: string, id: string) {
    const [row] = await this.db
      .select(displayedFact)
      .from(facts)
      .where(and(eq(facts.brandId, brandId), eq(facts.id, id)));
    return row;
  }

  async update(brandId: string, id: string, expectedRevision: number, data: Partial<EditableFact>) {
    const [row] = await this.db
      .update(facts)
      .set({ ...data, revision: sql`${facts.revision} + 1`, updatedAt: sql`now()` })
      .where(
        and(eq(facts.brandId, brandId), eq(facts.id, id), eq(facts.revision, expectedRevision)),
      )
      .returning(displayedFact);
    return row;
  }
}
