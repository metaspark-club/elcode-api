import { Inject, Injectable } from '@nestjs/common';
import { and, eq, exists, getViewSelectedFields, inArray, lte, ne, sql } from 'drizzle-orm';
import {
  PersistenceNotFoundError,
  RevisionConflictError,
} from '../common/errors/persistence.errors.js';
import { isUniqueViolation } from '../db/database-error.js';
import { DATABASE } from '../db/db.js';
import type { Db, DbExecutor, Transaction } from '../db/db.js';
import { factConflicts } from '../db/schema/fact-conflicts.js';
import { currentFacts, factRevisions, facts } from '../db/schema/facts.js';
import type { CurrentFact } from '../db/schema/facts.js';
import { sourceUsageDecisions } from '../db/schema/source-usage.js';
import { sourceFiles, sourceRevisions } from '../db/schema/sources.js';
import {
  fileForRevision,
  sourceAllowsPostFacts,
  usageForRevision,
} from '../sources/sources.repository.js';
import type { FactSourceLocator } from './fact-source.js';
import type { FactContent, FactSource, FactStatus, SupportLevel } from './facts.rules.js';

/** Revision fields that are not part of the editable content. */
export interface FactExtras {
  source?: FactSource;
  sourceLocator?: FactSourceLocator | null;
  supportLevel?: SupportLevel;
  linkedFields?: string[];
  needsRecheck?: boolean;
}
/**
 * Extras without undefined values: Drizzle inserts the column default for an undefined
 * key, which would reset a carried-over field such as `linked_fields`.
 */
function definedExtras(extras: FactExtras = {}): FactExtras {
  return Object.fromEntries(Object.entries(extras).filter(([, value]) => value !== undefined));
}
export type DisplayedFact = CurrentFact & { inConflict: boolean; sourceAllowsPosts: boolean };

@Injectable()
export class FactsRepository {
  constructor(@Inject(DATABASE) private readonly db: Db) {}

  /** Current revision of every fact of the brand, optionally one status, in ID order. */
  list(brandId: string, status?: FactStatus, db: DbExecutor = this.db) {
    return db
      .select()
      .from(currentFacts)
      .where(and(eq(currentFacts.brandId, brandId), status && eq(currentFacts.status, status)))
      .orderBy(currentFacts.id);
  }

  listForDisplay(
    brandId: string,
    status?: FactStatus,
    db: DbExecutor = this.db,
  ): Promise<DisplayedFact[]> {
    return db
      .select(this.displayedFields())
      .from(currentFacts)
      .where(and(eq(currentFacts.brandId, brandId), status && eq(currentFacts.status, status)))
      .orderBy(currentFacts.id);
  }

  async get(brandId: string, factId: string, db: DbExecutor = this.db) {
    const [row] = await db
      .select()
      .from(currentFacts)
      .where(and(eq(currentFacts.brandId, brandId), eq(currentFacts.id, factId)));
    return row;
  }

  async getForDisplay(
    brandId: string,
    factId: string,
    db: DbExecutor = this.db,
  ): Promise<DisplayedFact | undefined> {
    const [row] = await db
      .select(this.displayedFields())
      .from(currentFacts)
      .where(and(eq(currentFacts.brandId, brandId), eq(currentFacts.id, factId)));
    return row;
  }

  /** A new fact at revision 1. Returns its current row. */
  create(
    brandId: string,
    data: {
      content: FactContent;
      status: FactStatus;
      evidenceId?: string | null;
      extras?: FactExtras;
    },
    db: DbExecutor = this.db,
  ): Promise<CurrentFact> {
    return db.transaction(async (tx) => {
      const [fact] = await tx
        .insert(facts)
        .values({ brandId, evidenceId: data.evidenceId ?? null, currentRevision: 1 })
        .returning();
      if (!fact) throw new PersistenceNotFoundError();
      await tx.insert(factRevisions).values({
        brandId,
        factId: fact.id,
        revision: 1,
        status: data.status,
        ...data.content,
        ...definedExtras(data.extras),
      });
      const row = await this.get(brandId, fact.id, tx);
      if (!row) throw new PersistenceNotFoundError();
      return row;
    });
  }

  /**
   * Append the next revision when the current one is `expectedRevision`. Fields left out
   * of `extras` carry over from the current revision.
   */
  async append(
    brandId: string,
    factId: string,
    data: {
      expectedRevision: number;
      status: FactStatus;
      content: FactContent;
      extras?: FactExtras;
    },
    db: DbExecutor = this.db,
  ): Promise<CurrentFact> {
    try {
      return await db.transaction(async (tx) => {
        const current = await this.get(brandId, factId, tx);
        if (!current) throw new PersistenceNotFoundError();
        const next = data.expectedRevision + 1;
        // Compare-and-set on the pointer: it takes the row lock and fences concurrent writers.
        const [moved] = await tx
          .update(facts)
          .set({ currentRevision: next })
          .where(
            and(
              eq(facts.brandId, brandId),
              eq(facts.id, factId),
              eq(facts.currentRevision, data.expectedRevision),
            ),
          )
          .returning({ id: facts.id });
        if (!moved) throw new RevisionConflictError();
        await tx.insert(factRevisions).values({
          brandId,
          factId,
          revision: next,
          status: data.status,
          source: current.source,
          sourceLocator: current.sourceLocator,
          supportLevel: current.supportLevel,
          linkedFields: current.linkedFields,
          needsRecheck: current.needsRecheck,
          ...data.content,
          ...definedExtras(data.extras),
        });
        const row = await this.get(brandId, factId, tx);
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

  recheckForFacts(brandId: string, ids: string[], db: DbExecutor) {
    return db
      .select({ id: currentFacts.id, needsRecheck: currentFacts.needsRecheck })
      .from(currentFacts)
      .where(and(eq(currentFacts.brandId, brandId), inArray(currentFacts.id, ids)));
  }

  /**
   * Flag every live fact taken from revision `revision` or older of a file, by appending a
   * revision with `needs_recheck`. Runs inside the caller's source transaction.
   */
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
    const targets = await tx
      .select({ id: facts.id })
      .from(facts)
      .innerJoin(
        factRevisions,
        and(
          eq(factRevisions.factId, facts.id),
          eq(factRevisions.brandId, facts.brandId),
          eq(factRevisions.revision, facts.currentRevision),
        ),
      )
      .where(
        and(
          eq(facts.brandId, brandId),
          eq(factRevisions.needsRecheck, false),
          ne(factRevisions.status, 'retired'),
          inArray(sql<string>`lower(${factRevisions.sourceLocator}->>'source_revision_id')`, older),
        ),
      )
      .orderBy(facts.id)
      .for('update', { of: facts });
    for (const { id } of targets) {
      const current = await this.get(brandId, id, tx);
      if (!current) continue;
      await this.append(
        brandId,
        id,
        {
          expectedRevision: current.revision,
          status: current.status,
          content: {
            statement: current.statement,
            type: current.type,
            publicUse: current.publicUse,
            condition: current.condition,
            validFrom: current.validFrom,
            validTo: current.validTo,
          },
          extras: { needsRecheck: true },
        },
        tx,
      );
    }
  }

  private displayedFields() {
    // Single-table selects render columns unqualified, so name the outer view explicitly
    // inside these correlated subqueries.
    const fact = {
      id: sql.raw('"current_facts"."id"'),
      brandId: sql.raw('"current_facts"."brand_id"'),
      sourceLocator: sql.raw('"current_facts"."source_locator"'),
    };
    const eligibleSource = this.db
      .select({ id: sourceRevisions.id })
      .from(sourceRevisions)
      .innerJoin(sourceFiles, fileForRevision())
      .innerJoin(sourceUsageDecisions, usageForRevision())
      .where(
        and(
          sql`${sourceRevisions.brandId} = ${fact.brandId}`,
          sql`${sourceRevisions.id}::text = lower(${fact.sourceLocator}->>'source_revision_id')`,
          sourceAllowsPostFacts(),
        ),
      );
    return {
      ...getViewSelectedFields(currentFacts),
      inConflict: sql<boolean>`exists (
        select 1 from ${factConflicts} as conflict
        where conflict.brand_id = ${fact.brandId}
          and conflict.status = 'open'
          and conflict.statements @> jsonb_build_array(jsonb_build_object('kind', 'fact', 'id', ${fact.id}::text))
      )`,
      sourceAllowsPosts: sql<boolean>`(${fact.sourceLocator} is null or ${exists(eligibleSource)})`,
    };
  }
}
