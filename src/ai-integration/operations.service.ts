import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { SystemEchoInput } from '@elcode-org/contracts';
import { ApiError } from '../common/errors/api.error.js';
import { IdempotencyConflictError } from '../common/errors/persistence.errors.js';
import { BrandsRepository } from '../db/brands.repository.js';
import { DATABASE } from '../db/db.js';
import { isProcessingOperation } from '../ingestion/ingestion.rules.js';
import { APP_CONFIG } from '../config/config.js';
import type { AppConfig } from '../config/config.js';
import type { Db } from '../db/db.js';
import type { aiProposals } from '../db/schema/ai-integration.js';
import { AiOperationsRepository } from './ai-operations.repository.js';
import type { AiOperation } from './ai-operations.repository.js';
import { AiOperationsService } from './ai-operations.service.js';
import type { Dependency } from './input-hash.js';
import { ProposalsRepository } from './proposals.repository.js';
import { brandNotFound } from '../common/parse.js';
import { deadlineFromNow } from './operation-deadline.js';

interface CreateEcho {
  type: 'system.echo';
  input: SystemEchoInput;
  expectedRevision?: number;
  requestId?: string;
}

function operationNotFound() {
  return new ApiError(404, 'NOT_FOUND', 'Operation not found');
}

function serialize(operation: AiOperation, proposal?: typeof aiProposals.$inferSelect) {
  return {
    id: operation.id,
    type: operation.type,
    state: operation.state,
    failure:
      operation.failureCode && operation.failureReason
        ? { code: operation.failureCode, reason: operation.failureReason }
        : null,
    proposal: proposal
      ? {
          id: proposal.id,
          state: proposal.state,
          output: proposal.output,
          provenance: {
            prompt_version: proposal.provenance.promptVersion,
            model: proposal.provenance.modelVersion,
            pipeline_version: proposal.provenance.pipelineVersion,
          },
        }
      : null,
    created_at: operation.createdAt.toISOString(),
    updated_at: operation.updatedAt.toISOString(),
    finished_at: operation.finishedAt?.toISOString() ?? null,
  };
}

@Injectable()
export class OperationsService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    private readonly brands: BrandsRepository,
    private readonly creator: AiOperationsService,
    private readonly operations: AiOperationsRepository,
    private readonly proposals: ProposalsRepository,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async create(brandId: string, data: CreateEcho) {
    const { expectedRevision } = data;
    const dependsOn: Dependency[] =
      expectedRevision === undefined
        ? []
        : [{ record_type: 'brand', record_id: brandId, revision: expectedRevision }];
    try {
      const { operation } = await this.creator.create(
        brandId,
        {
          type: data.type,
          input: { ...data.input },
          requestId: data.requestId ?? randomUUID(),
          dependsOn,
          deadlineAt: deadlineFromNow(this.config),
        },
        async (tx) => {
          const revision = await this.brands.getRevisionForShare(brandId, brandId, tx);
          if (revision === undefined) throw brandNotFound();
          if (expectedRevision !== undefined && expectedRevision !== revision) {
            throw new ApiError(409, 'REVISION_CONFLICT', 'The brand revision has changed');
          }
        },
      );
      return { operation_id: operation.id };
    } catch (error) {
      if (error instanceof IdempotencyConflictError) {
        throw new ApiError(
          409,
          'IDEMPOTENCY_CONFLICT',
          'Request ID conflicts with an existing request',
        );
      }
      throw error;
    }
  }

  async get(brandId: string, id: string) {
    const operation = await this.operations.getById(brandId, id);
    if (!operation) throw operationNotFound();
    // Succeeded is terminal and the proposal was committed with the state change.
    const [proposal] =
      operation.state === 'succeeded' && !isProcessingOperation(operation.type)
        ? await this.proposals.listForOperation(brandId, id)
        : [];
    return serialize(operation, proposal);
  }

  cancel(brandId: string, id: string) {
    return this.db.transaction(async (tx) => {
      const operation = await this.operations.getForUpdate(brandId, id, tx);
      if (!operation || isProcessingOperation(operation.type)) throw operationNotFound();
      if (operation.state === 'cancelled') return serialize(operation);
      if (operation.state === 'succeeded' || operation.state === 'failed') {
        throw new ApiError(409, 'OPERATION_FINISHED', 'The operation has already finished');
      }
      return serialize(
        await this.operations.transition(brandId, id, operation.state, 'cancelled', {}, tx),
      );
    });
  }
}
