import { Inject, Injectable } from '@nestjs/common';
import type { JobsOptions } from 'bullmq';
import { PinoLogger } from 'nestjs-pino';
import { DATABASE } from '../../db/db.js';
import type { Db } from '../../db/db.js';
import { AiOperationsRepository } from '../ai-operations.repository.js';
import { OutboxRepository } from '../outbox.repository.js';
import type { OperationJob } from './operation-job.processor.js';
import { operationJobId } from './recovery-policy.js';

const DISPATCH_INTERVAL_MS = 500;
const DISPATCH_BATCH_SIZE = 20;
const RETENTION_SECONDS = 86_400;
export const OPERATION_QUEUE = Symbol('OPERATION_QUEUE');

export interface DispatchQueue {
  add(name: 'run', job: OperationJob, options: JobsOptions): Promise<unknown>;
}

type DispatchLog = { brand_id: string; operation_id: string; request_id?: string };

@Injectable()
export class OutboxDispatcher {
  private timer?: NodeJS.Timeout;
  private inFlight?: Promise<void>;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    private readonly outbox: OutboxRepository,
    private readonly operations: AiOperationsRepository,
    @Inject(OPERATION_QUEUE) private readonly queue: DispatchQueue,
    @Inject(PinoLogger) private readonly logger: Pick<PinoLogger, 'info' | 'error'>,
  ) {}

  start() {
    this.timer ??= setInterval(() => {
      this.inFlight ??= this.dispatchBatch().finally(() => {
        this.inFlight = undefined;
      });
    }, DISPATCH_INTERVAL_MS);
  }

  async stop() {
    clearInterval(this.timer);
    this.timer = undefined;
    await this.inFlight;
  }

  async dispatchBatch() {
    try {
      const processed = await this.db.transaction(async (tx) => {
        const rows = await this.outbox.claimPending(DISPATCH_BATCH_SIZE, tx);
        const dispatched: DispatchLog[] = [];
        for (const { id, brandId, operationId } of rows) {
          const context: DispatchLog = { brand_id: brandId, operation_id: operationId };
          try {
            await tx.transaction(async (savepoint) => {
              const operation = await this.operations.getById(brandId, operationId, savepoint);
              if (operation) context.request_id = operation.requestId;
              if (operation?.state === 'queued') {
                // BullMQ ignores a later add with the same job ID if Postgres rolls back.
                await this.queue.add(
                  'run',
                  { operationId, brandId },
                  {
                    jobId: operationJobId(operationId, operation.attempts),
                    delay: Math.max(0, (operation.nextAttemptAt?.getTime() ?? 0) - Date.now()),
                    attempts: 1,
                    removeOnComplete: { age: RETENTION_SECONDS },
                    removeOnFail: { age: RETENTION_SECONDS },
                  },
                );
              }
              await this.outbox.transition(brandId, id, 'pending', 'dispatched', savepoint);
            });
            dispatched.push(context);
          } catch {
            this.logger.error(context, 'Outbox dispatch failed');
          }
        }
        return dispatched;
      });
      for (const row of processed) this.logger.info(row, 'Outbox event dispatched');
    } catch {
      this.logger.error('Outbox dispatch batch failed');
    }
  }
}
