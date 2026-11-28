import { WorkspaceSettingsRepository } from '../db/workspace-settings.repository.js';
import { Inject, Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { ApiError } from '../common/errors/api.error.js';
import {
  PersistenceNotFoundError,
  RevisionConflictError,
} from '../common/errors/persistence.errors.js';
import { BrandsRepository } from '../db/brands.repository.js';
import type { CurrentFact } from '../db/schema/facts.js';
import { FactsRepository } from './facts.repository.js';
import type { DisplayedFact } from './facts.repository.js';
import { serializeFact } from './facts.response.js';
import type { PublicFact } from './facts.response.js';
import {
  actionStatus,
  editedStatus,
  FactRetiredError,
  isFactEligible,
  validateFactDates,
  validatePublicUse,
} from './facts.rules.js';
import type { FactAction, FactContent } from './facts.rules.js';
import { containsPrice } from './price-text.js';
import type {
  createFactBody,
  factActionBody,
  factsQuery,
  updateFactBody,
} from './facts.schemas.js';

export const FACTS_CLOCK = Symbol('FACTS_CLOCK');
export interface FactsClock {
  now(): Date;
}

function revisionConflict() {
  return new ApiError(409, 'REVISION_CONFLICT', 'The fact has changed since it was loaded.');
}

export function validateDates(validFrom: string | null, validTo: string | null) {
  const error = validateFactDates(validFrom, validTo);
  if (error) throw new ApiError(400, 'BAD_REQUEST', error);
}

/** Prices are given per post, never stored as facts (D-23). */
export function validatePrice(...values: (string | null | undefined)[]) {
  if (containsPrice(...values))
    throw new ApiError(
      400,
      'PRICE_NOT_A_FACT',
      'Prices cannot become facts. Add the price to the post brief.',
    );
}

export function validateContent(content: FactContent) {
  const error = validatePublicUse(content.publicUse, content.condition);
  if (error) throw new ApiError(400, 'BAD_REQUEST', error);
  validateDates(content.validFrom, content.validTo);
  validatePrice(content.statement, content.condition);
}

function contentOf(row: CurrentFact): FactContent {
  return {
    statement: row.statement,
    type: row.type,
    publicUse: row.publicUse,
    condition: row.condition,
    validFrom: row.validFrom,
    validTo: row.validTo,
  };
}

/** A live fact response with today's eligibility and conflict state. */
export function presentFact(row: DisplayedFact, today: string): PublicFact {
  return {
    ...serializeFact(row),
    eligible_now: isFactEligible(row, today, row.sourceAllowsPosts),
    in_conflict: row.inConflict,
  };
}

@Injectable()
export class FactsService {
  constructor(
    private readonly brands: BrandsRepository,
    private readonly repository: FactsRepository,
    @Inject(FACTS_CLOCK) private readonly clock: FactsClock,
    private readonly settings: WorkspaceSettingsRepository,
  ) {}

  async list(brandId: string, query: z.infer<typeof factsQuery>): Promise<{ facts: PublicFact[] }> {
    await this.requireBrand(brandId);
    const today = await this.today();
    const facts = (await this.repository.listForDisplay(brandId, query.status)).map((row) =>
      this.present(row, today),
    );
    return { facts: query.eligible === 'true' ? facts.filter((f) => f.eligible_now) : facts };
  }

  async get(brandId: string, factId: string): Promise<PublicFact> {
    await this.requireBrand(brandId);
    return this.present(await this.requireDisplayed(brandId, factId), await this.today());
  }

  async create(brandId: string, body: z.infer<typeof createFactBody>): Promise<PublicFact> {
    await this.requireBrand(brandId);
    const content: FactContent = {
      statement: body.statement,
      type: body.type,
      publicUse: body.public_use ?? 'internal',
      condition: body.condition ?? null,
      validFrom: body.valid_from ?? null,
      validTo: body.valid_to ?? null,
    };
    validateContent(content);
    const row = await this.repository.create(brandId, {
      content,
      status: 'unconfirmed',
      extras: { supportLevel: body.support_level, linkedFields: body.linked_fields },
    });
    return this.get(brandId, row.id);
  }

  async update(
    brandId: string,
    factId: string,
    body: z.infer<typeof updateFactBody>,
  ): Promise<PublicFact> {
    await this.requireBrand(brandId);
    const current = await this.repository.get(brandId, factId);
    if (!current) throw new ApiError(404, 'NOT_FOUND', 'Fact not found');
    const content: FactContent = {
      statement: body.statement,
      type: body.type,
      publicUse: body.public_use,
      condition: body.condition,
      validFrom: body.valid_from,
      validTo: body.valid_to,
    };
    validateContent(content);
    if (body.expected_revision !== current.revision) throw revisionConflict();
    return this.write(brandId, factId, () =>
      this.repository.append(brandId, factId, {
        expectedRevision: body.expected_revision,
        status: editedStatus(current, content),
        content,
        extras: { supportLevel: body.support_level, linkedFields: body.linked_fields },
      }),
    );
  }

  async act(
    brandId: string,
    factId: string,
    action: FactAction,
    body: z.infer<typeof factActionBody>,
  ): Promise<PublicFact> {
    await this.requireBrand(brandId);
    const current = await this.repository.get(brandId, factId);
    if (!current) throw new ApiError(404, 'NOT_FOUND', 'Fact not found');
    if (body.expected_revision !== current.revision) throw revisionConflict();
    return this.write(brandId, factId, async () => {
      const status = actionStatus(current.status, action, current.needsRecheck);
      if (status === null) return current;
      // A stored price predates D-23's checks; it must be edited out before confirming.
      if (status === 'confirmed') validatePrice(current.statement, current.condition);
      return this.repository.append(brandId, factId, {
        expectedRevision: body.expected_revision,
        status,
        content: contentOf(current),
        extras: status === 'confirmed' ? { needsRecheck: false } : undefined,
      });
    });
  }

  private async write(brandId: string, factId: string, run: () => Promise<CurrentFact>) {
    try {
      await run();
    } catch (error) {
      if (error instanceof FactRetiredError) throw new ApiError(409, 'FACT_RETIRED', error.message);
      if (error instanceof RevisionConflictError) throw revisionConflict();
      if (error instanceof PersistenceNotFoundError)
        throw new ApiError(404, 'NOT_FOUND', 'Fact not found');
      throw error;
    }
    return this.present(await this.requireDisplayed(brandId, factId), await this.today());
  }

  private today(): Promise<string> {
    return this.settings.today(this.clock.now());
  }

  private present(row: DisplayedFact, today: string): PublicFact {
    return presentFact(row, today);
  }

  private async requireBrand(brandId: string) {
    if (!(await this.brands.getById(brandId, brandId)))
      throw new ApiError(404, 'NOT_FOUND', 'Brand not found');
  }

  private async requireDisplayed(brandId: string, factId: string) {
    const row = await this.repository.getForDisplay(brandId, factId);
    if (!row) throw new ApiError(404, 'NOT_FOUND', 'Fact not found');
    return row;
  }
}
