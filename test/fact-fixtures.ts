import { and, eq, sql } from 'drizzle-orm';
import type { DbExecutor } from '../src/db/db.js';
import { currentFacts, factRevisions, facts } from '../src/db/schema/facts.js';
import type { CurrentFact } from '../src/db/schema/facts.js';
import type { FactSourceLocator } from '../src/knowledge/fact-source.js';

type Revision = typeof factRevisions.$inferInsert;
type Locator = Partial<FactSourceLocator> & { source_revision_id: string };
/** A fact row as tests describe it; a locator makes it source-backed (`source: evidence`). */
export interface FactFixture {
  brandId: string;
  statement: string;
  type: Revision['type'];
  status?: Revision['status'];
  publicUse?: Revision['publicUse'];
  condition?: string | null;
  validFrom?: string | null;
  validTo?: string | null;
  sourceLocator?: Locator | null;
  evidenceId?: string | null;
  needsRecheck?: boolean;
  supportLevel?: Revision['supportLevel'];
  linkedFields?: string[];
  updatedAt?: Date;
}

function locator(value: Locator, statement: string): FactSourceLocator {
  return {
    passage_label: 'P1',
    page: null,
    heading: null,
    quote: statement,
    ...value,
  };
}

function revisionValues(fixture: FactFixture) {
  const source = fixture.sourceLocator
    ? {
        source: 'evidence' as const,
        sourceLocator: locator(fixture.sourceLocator, fixture.statement),
      }
    : { source: 'user_statement' as const, sourceLocator: null };
  return {
    status: fixture.status ?? 'unconfirmed',
    statement: fixture.statement,
    type: fixture.type,
    publicUse: fixture.publicUse ?? 'internal',
    condition: fixture.condition ?? null,
    validFrom: fixture.validFrom ?? null,
    validTo: fixture.validTo ?? null,
    needsRecheck: fixture.needsRecheck ?? false,
    supportLevel: fixture.supportLevel ?? 'stated',
    linkedFields: fixture.linkedFields ?? [],
    ...(fixture.updatedAt && { createdAt: fixture.updatedAt }),
    ...source,
  };
}

/** Insert facts at revision 1, bypassing the API's checks, and return their current rows. */
export async function insertFacts(db: DbExecutor, fixtures: FactFixture[]): Promise<CurrentFact[]> {
  const rows: CurrentFact[] = [];
  for (const fixture of fixtures) {
    const [fact] = await db
      .insert(facts)
      .values({ brandId: fixture.brandId, evidenceId: fixture.evidenceId ?? null })
      .returning();
    if (!fact) throw new Error('Missing fact fixture');
    await db.insert(factRevisions).values({
      brandId: fixture.brandId,
      factId: fact.id,
      revision: 1,
      ...revisionValues(fixture),
    });
    rows.push(await readFact(db, fixture.brandId, fact.id));
  }
  return rows;
}

export async function insertFact(db: DbExecutor, fixture: FactFixture): Promise<CurrentFact> {
  const [row] = await insertFacts(db, [fixture]);
  if (!row) throw new Error('Missing fact fixture');
  return row;
}

/**
 * Append a revision that changes the given fields, as stored data from an older release
 * or a concurrent writer would, bypassing the API's checks.
 */
export async function reviseFact(
  db: DbExecutor,
  brandId: string,
  id: string,
  changes: Partial<Omit<FactFixture, 'brandId' | 'evidenceId'>>,
): Promise<CurrentFact> {
  const current = await readFact(db, brandId, id);
  const fixture: FactFixture = {
    ...current,
    sourceLocator: current.sourceLocator,
    ...changes,
  };
  await db
    .update(facts)
    .set({ currentRevision: sql`${facts.currentRevision} + 1` })
    .where(and(eq(facts.brandId, brandId), eq(facts.id, id)));
  await db.insert(factRevisions).values({
    brandId,
    factId: id,
    revision: current.revision + 1,
    ...revisionValues(fixture),
  });
  return readFact(db, brandId, id);
}

export async function readFact(db: DbExecutor, brandId: string, id: string) {
  const [row] = await db
    .select()
    .from(currentFacts)
    .where(and(eq(currentFacts.brandId, brandId), eq(currentFacts.id, id)));
  if (!row) throw new Error('Missing fact');
  return row;
}
