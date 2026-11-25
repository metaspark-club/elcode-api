import { Inject, Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { ApiError } from '../common/errors/api.error.js';
import { BrandsRepository } from '../db/brands.repository.js';
import { FactsRepository } from './facts.repository.js';
import { serializeFact } from './facts.response.js';
import {
  confirmationError,
  isDateValidCandidate,
  validateFactDates,
  validatePublicUse,
} from './facts.rules.js';
import { containsPrice } from './price-text.js';
import type {
  confirmFactBody,
  createFactBody,
  factsQuery,
  patchFactBody,
} from './facts.schemas.js';

export const FACTS_CLOCK = Symbol('FACTS_CLOCK');
export interface FactsClock {
  now(): Date;
}

type FactChanges = z.infer<typeof patchFactBody> | z.infer<typeof confirmFactBody>;

function presentFact(row: Parameters<typeof serializeFact>[0] & { inConflict: boolean }) {
  return { ...serializeFact(row), in_conflict: row.inConflict };
}

function revisionConflict() {
  return new ApiError(409, 'REVISION_CONFLICT', 'The fact has changed since it was loaded.');
}

export function validateDates(validFrom: string | null, validTo: string | null) {
  const error = validateFactDates(validFrom, validTo);
  if (error) throw new ApiError(400, 'BAD_REQUEST', error);
}

export function validatePrice(...values: (string | null | undefined)[]) {
  if (containsPrice(...values))
    throw new ApiError(
      400,
      'PRICE_NOT_A_FACT',
      'Prices cannot become facts. Add the price to the post brief.',
    );
}

@Injectable()
export class FactsService {
  constructor(
    private readonly brands: BrandsRepository,
    private readonly repository: FactsRepository,
    @Inject(FACTS_CLOCK) private readonly clock: FactsClock,
  ) {}

  async create(brandId: string, body: z.infer<typeof createFactBody>) {
    await this.requireBrand(brandId);
    validatePrice(body.statement, body.condition);
    validateDates(body.valid_from ?? null, body.valid_to ?? null);
    const row = await this.repository.create(brandId, {
      statement: body.statement,
      type: body.type,
      condition: body.condition,
      validFrom: body.valid_from,
      validTo: body.valid_to,
      supportLevel: body.support_level,
      linkedFields: body.linked_fields,
    });
    return presentFact({ ...row, inConflict: false });
  }

  async list(brandId: string, query: z.infer<typeof factsQuery>) {
    await this.requireBrand(brandId);
    const rows = await this.repository.listForDisplay(
      brandId,
      query.status,
      query.eligible === 'true',
    );
    if (!query.eligible) return { facts: rows.map(presentFact) };
    const today = this.clock.now().toISOString().slice(0, 10);
    return { facts: rows.filter((row) => isDateValidCandidate(row, today)).map(presentFact) };
  }

  async get(brandId: string, id: string) {
    return presentFact(await this.requireFact(brandId, id));
  }

  patch(brandId: string, id: string, body: z.infer<typeof patchFactBody>) {
    return this.change(brandId, id, body, false);
  }

  confirm(brandId: string, id: string, body: z.infer<typeof confirmFactBody>) {
    return this.change(brandId, id, body, true);
  }

  private async change(brandId: string, id: string, body: FactChanges, confirm: boolean) {
    const current = await this.requireFact(brandId, id);
    if (current.revision !== body.expected_revision) throw revisionConflict();
    if (confirm && current.status === 'confirmed' && !current.needsRecheck)
      throw new ApiError(409, 'FACT_ALREADY_CONFIRMED', 'The fact is already confirmed.');

    const condition = body.condition === undefined ? current.condition : body.condition;
    const statement =
      'statement' in body ? (body.statement ?? current.statement) : current.statement;
    validatePrice(statement, condition);
    const validFrom = body.valid_from === undefined ? current.validFrom : body.valid_from;
    const validTo = body.valid_to === undefined ? current.validTo : body.valid_to;
    const publicUse = body.public_use ?? current.publicUse;
    const error = confirm
      ? confirmationError(body.public_use, condition)
      : validatePublicUse(publicUse, condition);
    if (error) throw new ApiError(400, 'BAD_REQUEST', error);
    validateDates(validFrom, validTo);

    const row = await this.repository.update(brandId, id, body.expected_revision, {
      ...('statement' in body && { statement: body.statement }),
      ...('type' in body && { type: body.type }),
      ...('support_level' in body && { supportLevel: body.support_level }),
      ...('linked_fields' in body && { linkedFields: body.linked_fields }),
      status: confirm ? 'confirmed' : current.status,
      publicUse,
      condition,
      validFrom,
      validTo,
      ...(confirm && { needsRecheck: false }),
    });
    if (!row) throw revisionConflict();
    return presentFact(row);
  }

  private async requireBrand(brandId: string) {
    if (!(await this.brands.getById(brandId, brandId)))
      throw new ApiError(404, 'NOT_FOUND', 'Brand not found');
  }

  private async requireFact(brandId: string, id: string) {
    await this.requireBrand(brandId);
    const row = await this.repository.get(brandId, id);
    if (!row) throw new ApiError(404, 'NOT_FOUND', 'Fact not found');
    return row;
  }
}
