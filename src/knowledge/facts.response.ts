import type { facts } from '../db/schema/facts.js';
import { evidenceSourceLocator } from './fact-source.js';

export function serializeFact(row: typeof facts.$inferSelect) {
  return {
    id: row.id,
    brand_id: row.brandId,
    statement: row.statement,
    type: row.type,
    source: row.source === 'evidence' ? evidenceSourceLocator.parse(row.sourceLocator) : row.source,
    evidence_id: row.evidenceId,
    needs_recheck: row.needsRecheck,
    status: row.status,
    public_use: row.publicUse,
    condition: row.condition,
    valid_from: row.validFrom,
    valid_to: row.validTo,
    support_level: row.supportLevel,
    linked_fields: row.linkedFields,
    revision: row.revision,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

export type PublicFact = ReturnType<typeof serializeFact>;
