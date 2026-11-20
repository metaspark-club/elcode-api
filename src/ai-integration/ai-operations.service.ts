import { Inject, Injectable } from '@nestjs/common';
import { DATABASE } from '../db/db.js';
import type { Db, Transaction } from '../db/db.js';
import { IdempotencyConflictError } from '../common/errors/persistence.errors.js';
import { hashInput } from './input-hash.js';
import type { Json, Dependency } from './input-hash.js';
import { operationTypeSchema } from './operation-types.js';
import type { OperationType } from './operation-types.js';
import { InputSnapshotsRepository } from './input-snapshots.repository.js';
import { AiOperationsRepository } from './ai-operations.repository.js';
import { OutboxRepository } from './outbox.repository.js';
import type { aiOperations } from '../db/schema/ai-integration.js';
export interface CreateOperation {
  type: OperationType;
  requestId: string;
  input: Json;
  dependsOn: Dependency[];
  deadlineAt: Date;
}
function isRequestIdConflict(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  if (
    'code' in error &&
    error.code === '23505' &&
    'constraint' in error &&
    error.constraint === 'ai_operations_request_id_unique'
  )
    return true;
  return 'cause' in error && isRequestIdConflict(error.cause);
}
function existingResult(
  operation: typeof aiOperations.$inferSelect | undefined,
  inputHash: string,
) {
  if (!operation || operation.inputHash !== inputHash) throw new IdempotencyConflictError();
  return { operation, created: false };
}
@Injectable()
export class AiOperationsService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    private readonly snapshots: InputSnapshotsRepository,
    private readonly operations: AiOperationsRepository,
    private readonly outbox: OutboxRepository,
  ) {}
  async create(
    brandId: string,
    data: CreateOperation,
    verify?: (tx: Transaction) => Promise<void>,
  ) {
    operationTypeSchema.parse(data.type);
    const inputHash = hashInput(data.input, data.dependsOn);
    const existing = await this.operations.getByRequestId(brandId, data.requestId);
    if (existing) return existingResult(existing, inputHash);
    const verification = { inProgress: false };
    try {
      return await this.db.transaction(async (tx) => {
        if (verify) {
          verification.inProgress = true;
          await verify(tx);
          verification.inProgress = false;
        }
        const snapshot = await this.snapshots.insert(
          brandId,
          { input: data.input, dependsOn: data.dependsOn, inputHash },
          tx,
        );
        const operation = await this.operations.insert(
          brandId,
          {
            type: data.type,
            requestId: data.requestId,
            snapshotId: snapshot.id,
            inputHash,
            deadlineAt: data.deadlineAt,
          },
          tx,
        );
        await this.outbox.insert(brandId, { operationId: operation.id }, tx);
        return { operation, created: true };
      });
    } catch (error) {
      // The failed transaction is fully rolled back before the winning row is read.
      const requestIdConflict = isRequestIdConflict(error);
      if (verification.inProgress || requestIdConflict) {
        // A replay may have committed while verification was waiting on a brand edit.
        const winner = await this.operations.getByRequestId(brandId, data.requestId);
        if (winner || requestIdConflict) return existingResult(winner, inputHash);
      }
      throw error;
    }
  }
}
