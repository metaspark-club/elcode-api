import type { IngestionRepository } from '../ingestion/ingestion.repository.js';

export function serializeEvidence({
  item,
  passageId,
  location,
  sourceRevisionId,
  archived,
}: Awaited<ReturnType<IngestionRepository['listEvidence']>>[number]) {
  return {
    id: item.id,
    file_id: item.fileId,
    source_revision_id: sourceRevisionId,
    source_revision: item.revision,
    archived,
    status: item.status,
    revision: item.reviewRevision,
    reviewed_by: item.reviewedBy,
    reviewed_at: item.reviewedAt?.toISOString() ?? null,
    passage_id: passageId,
    passage: item.passageOrdinal,
    location,
    statement: item.statement,
    quote: item.quote,
    type: item.type,
    support_level: item.supportLevel,
    condition: item.condition,
    valid_from: item.validFrom,
    valid_to: item.validTo,
    entities: item.entities,
    field_hints: item.fieldHints,
    sensitivity: item.sensitivity,
    default_public_use: 'internal' as const,
    confidence: item.confidence,
  };
}
