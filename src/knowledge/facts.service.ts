import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { ApiError } from '../common/errors/api.error.js';
import {
  PersistenceNotFoundError,
  RevisionConflictError,
} from '../common/errors/persistence.errors.js';
import { BrandsRepository } from '../db/brands.repository.js';
import type { factRevisions } from '../db/schema/knowledge.js';
import {
  actionStatus,
  editedStatus,
  FactRetiredError,
  isFactEligible,
  isValidFactContent,
  utcToday,
} from './fact.rules.js';
import type {
  FactAction,
  FactContent,
  FactSource,
  FactStatus,
  FactType,
  PublicUse,
} from './fact.rules.js';
import { FactsRepository } from './facts.repository.js';
import type { createFactBody, factActionBody, updateFactBody } from './facts.schemas.js';

export interface PublicFact {
  id: string;
  revision: number;
  status: FactStatus;
  statement: string;
  type: FactType;
  source: FactSource;
  public_use: PublicUse;
  condition: string | null;
  valid_from: string | null;
  valid_to: string | null;
  eligible_now: boolean;
  updated_at: string;
}
@Injectable()
export class FactsService {
  constructor(
    private readonly brands: BrandsRepository,
    private readonly repository: FactsRepository,
  ) {}
  async list(brandId: string): Promise<{ facts: PublicFact[] }> {
    if (!(await this.brands.getById(brandId, brandId)))
      throw new ApiError(404, 'NOT_FOUND', 'Brand not found');
    return {
      facts: (await this.repository.listCurrent(brandId)).map((row) => this.serialize(row)),
    };
  }
  async create(brandId: string, body: z.infer<typeof createFactBody>): Promise<PublicFact> {
    if (!(await this.brands.getById(brandId, brandId)))
      throw new ApiError(404, 'NOT_FOUND', 'Brand not found');
    const content: FactContent = {
      statement: body.statement,
      type: body.type,
      publicUse: body.public_use ?? 'internal',
      condition: body.condition ?? null,
      validFrom: body.valid_from ?? null,
      validTo: body.valid_to ?? null,
    };
    if (!isValidFactContent(content)) throw new ApiError(400, 'BAD_REQUEST', 'Invalid fact');
    return this.serialize(await this.repository.create(brandId, content));
  }
  async update(
    brandId: string,
    factId: string,
    body: z.infer<typeof updateFactBody>,
  ): Promise<PublicFact> {
    if (!(await this.brands.getById(brandId, brandId)))
      throw new ApiError(404, 'NOT_FOUND', 'Brand not found');
    const current = await this.repository.getCurrent(brandId, factId);
    if (!current) throw new ApiError(404, 'NOT_FOUND', 'Fact not found');
    const content: FactContent = {
      statement: body.statement,
      type: body.type,
      publicUse: body.public_use,
      condition: body.condition,
      validFrom: body.valid_from,
      validTo: body.valid_to,
    };
    if (!isValidFactContent(content)) throw new ApiError(400, 'BAD_REQUEST', 'Invalid fact');
    if (body.expected_revision !== current.revision)
      throw new ApiError(409, 'REVISION_CONFLICT', 'The fact has changed since it was loaded.');
    try {
      const status = editedStatus(current, content);
      return this.serialize(
        await this.repository.append(brandId, factId, {
          expectedRevision: body.expected_revision,
          status,
          content,
        }),
      );
    } catch (error) {
      if (error instanceof FactRetiredError) throw new ApiError(409, 'FACT_RETIRED', error.message);
      if (error instanceof RevisionConflictError)
        throw new ApiError(409, 'REVISION_CONFLICT', 'The fact has changed since it was loaded.');
      if (error instanceof PersistenceNotFoundError)
        throw new ApiError(404, 'NOT_FOUND', 'Fact not found');
      throw error;
    }
  }
  async act(
    brandId: string,
    factId: string,
    action: FactAction,
    body: z.infer<typeof factActionBody>,
  ): Promise<PublicFact> {
    if (!(await this.brands.getById(brandId, brandId)))
      throw new ApiError(404, 'NOT_FOUND', 'Brand not found');
    const current = await this.repository.getCurrent(brandId, factId);
    if (!current) throw new ApiError(404, 'NOT_FOUND', 'Fact not found');
    if (body.expected_revision !== current.revision)
      throw new ApiError(409, 'REVISION_CONFLICT', 'The fact has changed since it was loaded.');
    try {
      const status = actionStatus(current.status, action);
      if (status === null) return this.serialize(current);
      const content: FactContent = {
        statement: current.statement,
        type: current.type,
        publicUse: current.publicUse,
        condition: current.condition,
        validFrom: current.validFrom,
        validTo: current.validTo,
      };
      return this.serialize(
        await this.repository.append(brandId, factId, {
          expectedRevision: body.expected_revision,
          status,
          content,
        }),
      );
    } catch (error) {
      if (error instanceof FactRetiredError) throw new ApiError(409, 'FACT_RETIRED', error.message);
      if (error instanceof RevisionConflictError)
        throw new ApiError(409, 'REVISION_CONFLICT', 'The fact has changed since it was loaded.');
      if (error instanceof PersistenceNotFoundError)
        throw new ApiError(404, 'NOT_FOUND', 'Fact not found');
      throw error;
    }
  }
  private serialize(row: typeof factRevisions.$inferSelect): PublicFact {
    return {
      id: row.factId,
      revision: row.revision,
      status: row.status,
      statement: row.statement,
      type: row.type,
      source: row.source,
      public_use: row.publicUse,
      condition: row.condition,
      valid_from: row.validFrom,
      valid_to: row.validTo,
      eligible_now: isFactEligible(row, utcToday(new Date())),
      updated_at: row.createdAt.toISOString(),
    };
  }
}
