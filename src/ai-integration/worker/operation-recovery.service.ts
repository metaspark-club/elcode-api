import { Inject, Injectable } from '@nestjs/common';
import { DATABASE } from '../../db/db.js';
import type { Db, Transaction } from '../../db/db.js';
import { IngestionRepository } from '../../ingestion/ingestion.repository.js';
import { isProcessingOperation, processingFailure } from '../../ingestion/ingestion.rules.js';
import { AiOperationsRepository } from '../ai-operations.repository.js';
import type { AiOperation } from '../ai-operations.repository.js';
import { OutboxRepository } from '../outbox.repository.js';
import { failureReasons } from './operation-results.service.js';
import { MAX_OPERATION_ATTEMPTS } from './recovery-policy.js';

@Injectable()
export class OperationRecoveryService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    private readonly operations: AiOperationsRepository,
    private readonly outbox: OutboxRepository,
    private readonly ingestion: IngestionRepository,
  ) {}

  requeue(
    operation: AiOperation,
    options: { expectedAttempts: number; delayMs: number },
    tx?: Transaction,
  ) {
    const recover = async (transaction: Transaction) => {
      const { brandId, id } = operation;
      const { expectedAttempts, delayMs } = options;
      if (expectedAttempts >= MAX_OPERATION_ATTEMPTS) {
        await this.fail(
          { ...operation, state: 'running', attempts: expectedAttempts },
          'retries_exhausted',
          transaction,
        );
        return 'retries_exhausted' as const;
      }
      await this.operations.transition(
        brandId,
        id,
        'running',
        'queued',
        {
          expectedAttempts,
          nextAttemptAt: new Date(Date.now() + delayMs),
        },
        transaction,
      );
      await this.outbox.insert(brandId, { operationId: id }, transaction);
      return 'requeued' as const;
    };
    return tx ? recover(tx) : this.db.transaction(recover);
  }

  timeout(operation: AiOperation, tx?: Transaction) {
    return tx
      ? this.fail(operation, 'timeout', tx)
      : this.db.transaction((transaction) => this.fail(operation, 'timeout', transaction));
  }

  private async fail(
    operation: AiOperation,
    code: 'timeout' | 'retries_exhausted',
    tx: Transaction,
  ) {
    const updated = await this.operations.transition(
      operation.brandId,
      operation.id,
      operation.state,
      'failed',
      {
        expectedAttempts: operation.attempts,
        failureCode: code,
        failureReason: failureReasons[code],
      },
      tx,
    );
    if (isProcessingOperation(operation.type))
      await this.ingestion.finish(
        operation.brandId,
        operation.id,
        processingFailure(operation.type, failureReasons[code]),
        tx,
      );
    return updated;
  }
}
