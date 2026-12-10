import { WorkspaceSettingsRepository } from '../db/workspace-settings.repository.js';
import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { ApiError } from '../common/errors/api.error.js';
import { BrandsRepository } from '../db/brands.repository.js';
import { passageLabel } from '../ingestion/evidence.rules.js';
import { IngestionRepository } from '../ingestion/ingestion.repository.js';
import { SourcesRepository } from '../sources/sources.repository.js';
import { serializeEvidence } from './evidence-review.response.js';
import { evidenceTransition } from './evidence-review.rules.js';
import type {
  confirmEvidenceBody,
  evidenceDecisionBody,
  evidenceQuery,
} from './evidence-review.schemas.js';
import { FactsRepository } from './facts.repository.js';
import { factTypes, validatePublicUse } from './facts.rules.js';
import { presentFact, validateDates, validatePrice } from './facts.service.js';
import { brandNotFound } from '../common/parse.js';

type DecisionBody = z.infer<typeof evidenceDecisionBody>;
type ConfirmBody = z.infer<typeof confirmEvidenceBody>;
type EvidenceRow = NonNullable<Awaited<ReturnType<IngestionRepository['reviewEvidence']>>>;
type FactEvidence = Pick<EvidenceRow, 'sourceRevisionId' | 'location'> & {
  item: Pick<
    EvidenceRow['item'],
    'id' | 'type' | 'passageOrdinal' | 'quote' | 'condition' | 'validFrom' | 'validTo'
  >;
};
type Decision =
  { action: 'reject' | 'reopen'; body: DecisionBody } | { action: 'confirm'; body: ConfirmBody };

function revisionConflict() {
  return new ApiError(409, 'REVISION_CONFLICT', 'The evidence has changed since it was loaded.');
}

export function confirmedFact(row: FactEvidence, body: ConfirmBody) {
  if (!factTypes.some((type) => type === row.item.type))
    throw new ApiError(400, 'BAD_REQUEST', 'This evidence type cannot become a fact.');
  const detected = row.item.condition;
  const decision = body.condition_decision;
  // A detected condition always needs an explicit keep or dismiss, whatever else is sent.
  if (detected !== null && decision === undefined)
    throw new ApiError(
      400,
      'CONDITION_DECISION_REQUIRED',
      'Choose whether to keep or dismiss the detected condition.',
    );
  if (decision !== undefined && detected === null)
    throw new ApiError(400, 'BAD_REQUEST', 'This evidence has no detected condition.');
  const publicUse =
    decision === 'keep' && body.public_use === 'yes' ? 'conditional' : body.public_use;
  const chosen = decision === 'keep' ? (body.condition ?? detected) : (body.condition ?? null);
  // Internal facts carry no condition; only conditional public use keeps one.
  const condition = publicUse === 'internal' ? null : chosen;
  const error = validatePublicUse(publicUse, condition);
  if (error) throw new ApiError(400, 'BAD_REQUEST', error);
  const validFrom = body.valid_from === undefined ? row.item.validFrom : body.valid_from;
  const validTo = body.valid_to === undefined ? row.item.validTo : body.valid_to;
  validateDates(validFrom, validTo);
  validatePrice(body.statement, condition, row.item.quote);
  return {
    evidenceId: row.item.id,
    status: 'confirmed',
    content: {
      statement: body.statement,
      type: body.type,
      publicUse,
      condition,
      validFrom,
      validTo,
    },
    extras: {
      source: 'evidence',
      supportLevel: body.support_level,
      sourceLocator: {
        source_revision_id: row.sourceRevisionId,
        passage_label: passageLabel(row.item.passageOrdinal),
        page: row.location.page && row.location.page > 0 ? row.location.page : null,
        heading: row.location.heading_path?.join(' / ').trim() || null,
        quote: row.item.quote,
      },
    },
  } as const;
}

@Injectable()
export class EvidenceReviewService {
  constructor(
    private readonly brands: BrandsRepository,
    private readonly sources: SourcesRepository,
    private readonly ingestion: IngestionRepository,
    private readonly facts: FactsRepository,
    private readonly settings: WorkspaceSettingsRepository,
  ) {}

  async list(brandId: string, filters: z.infer<typeof evidenceQuery>) {
    if (!(await this.brands.getById(brandId, brandId))) throw brandNotFound();
    const limit = Number(filters.limit ?? 25);
    const rows = await this.ingestion.listBrandEvidence(brandId, { ...filters, limit });
    return {
      items: rows.slice(0, limit).map(serializeEvidence),
      next_cursor: rows.length > limit ? (rows[limit - 1]?.item.id ?? null) : null,
    };
  }

  review(brandId: string, id: string, decision: Decision) {
    return this.sources.transaction(async (tx) => {
      const initial = await this.ingestion.reviewEvidence(brandId, id, tx);
      if (!initial) {
        // Evidence of a replaced or reprocessed file still exists: report the stale view.
        if (await this.ingestion.evidenceExists(brandId, id, tx)) throw revisionConflict();
        throw new ApiError(404, 'NOT_FOUND', 'Evidence not found');
      }
      // Source replacement and reprocessing take the same lock before touching evidence.
      const file = await this.sources.lockFile(brandId, initial.item.fileId, tx);
      if (file?.archived)
        throw new ApiError(
          409,
          'SOURCE_ARCHIVED',
          'Restore the source file before reviewing its evidence.',
        );
      const row = await this.ingestion.reviewEvidence(brandId, id, tx);
      if (!file || !row || !row.active || file.currentRevision !== row.item.revision)
        throw revisionConflict();
      if (row.item.reviewRevision !== decision.body.expected_revision) throw revisionConflict();
      const status = evidenceTransition(row.item.status, decision.action);
      if (!status)
        throw new ApiError(
          409,
          'EVIDENCE_STATE_CONFLICT',
          'This evidence cannot be moved to that state.',
        );

      const factInput = decision.action === 'confirm' ? confirmedFact(row, decision.body) : null;
      const reviewed = await this.ingestion.saveReview(
        brandId,
        id,
        row.item.reviewRevision,
        status,
        decision.body.reviewed_by ?? 'pilot_user',
        decision.action === 'confirm' && factInput
          ? {
              conditionDecision: decision.body.condition_decision,
              condition: factInput.content.condition,
            }
          : null,
        tx,
      );
      if (!reviewed) throw revisionConflict();
      const evidence = serializeEvidence({ ...row, item: reviewed });
      if (!factInput) return evidence;
      const created = await this.facts.create(brandId, factInput, tx);
      const fact = await this.facts.getForDisplay(brandId, created.id, tx);
      if (!fact) throw revisionConflict();
      return { evidence, fact: presentFact(fact, await this.settings.today(new Date(), tx)) };
    });
  }
}
