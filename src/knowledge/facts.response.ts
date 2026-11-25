import type { CurrentFact } from '../db/schema/facts.js';
import { evidenceSourceLocator } from './fact-source.js';
import type { FactSourceLocator } from './fact-source.js';

/** `user_statement`, or where in which file version the fact came from (spec 13). */
export type PublicFactSource = 'user_statement' | Required<FactSourceLocator>;

export function factSource(row: Pick<CurrentFact, 'source' | 'sourceLocator'>): PublicFactSource {
  return row.source === 'evidence'
    ? evidenceSourceLocator.parse(row.sourceLocator)
    : 'user_statement';
}

/** The stored fields of a fact at its current revision. */
export function serializeFact(row: CurrentFact) {
  return {
    id: row.id,
    brand_id: row.brandId,
    revision: row.revision,
    status: row.status,
    statement: row.statement,
    type: row.type,
    source: factSource(row),
    public_use: row.publicUse,
    condition: row.condition,
    valid_from: row.validFrom,
    valid_to: row.validTo,
    support_level: row.supportLevel,
    linked_fields: row.linkedFields,
    evidence_id: row.evidenceId,
    needs_recheck: row.needsRecheck,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

export type StoredFact = ReturnType<typeof serializeFact>;
/** A live fact response: stored fields plus today's eligibility and conflict state. */
export type PublicFact = StoredFact & { eligible_now: boolean; in_conflict: boolean };
