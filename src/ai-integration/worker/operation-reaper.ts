import { Inject, Injectable } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';
import { APP_CONFIG } from '../../config/config.js';
import type { AppConfig } from '../../config/config.js';
import { DATABASE } from '../../db/db.js';
import type { Db } from '../../db/db.js';
import type { AiOperation } from '../ai-operations.repository.js';
import { OutboxRepository } from '../outbox.repository.js';
import { AiServiceClient, contentRoute } from './ai-service.client.js';
import { OperationRecoveryRepository } from './operation-recovery.repository.js';
import { OperationRecoveryService } from './operation-recovery.service.js';
import { OperationUsageRecorder } from './operation-usage.recorder.js';
import { OPERATION_QUEUE } from './outbox-dispatcher.js';
import { operationJobId } from './recovery-policy.js';

export interface RecoveryQueue {
  jobState(jobId: string): Promise<string | undefined>;
  removeJob(jobId: string): Promise<void>;
}
type RecoveryAction = 'requeued' | 'timed_out' | 'retries_exhausted' | 'redispatched';

@Injectable()
export class OperationReaper {
  private timer?: NodeJS.Timeout;
  private inFlight?: Promise<void>;
  private readonly shutdown = new AbortController();

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    private readonly claims: OperationRecoveryRepository,
    private readonly recovery: OperationRecoveryService,
    private readonly outbox: OutboxRepository,
    @Inject(OPERATION_QUEUE) private readonly queue: RecoveryQueue,
    @Inject(AiServiceClient) private readonly ai: Pick<AiServiceClient, 'cancel'>,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(PinoLogger) private readonly logger: Pick<PinoLogger, 'info' | 'error'>,
    @Inject(OperationUsageRecorder)
    private readonly usage: Pick<OperationUsageRecorder, 'fromStatus'>,
  ) {}

  start() {
    if (this.shutdown.signal.aborted) return;
    this.timer ??= setInterval(() => {
      void this.sweep();
    }, this.config.REAPER_INTERVAL_MS);
  }

  async stop() {
    clearInterval(this.timer);
    this.timer = undefined;
    this.shutdown.abort();
    await this.inFlight;
  }

  sweep() {
    if (this.shutdown.signal.aborted) return Promise.resolve();
    this.inFlight ??= this.runSweep().finally(() => {
      this.inFlight = undefined;
    });
    return this.inFlight;
  }

  private async runSweep() {
    const now = new Date();
    let afterId: string | undefined;
    try {
      while (!this.isStopping()) {
        const batch = await this.db.transaction(async (tx) => {
          const rows = await this.claims.claimRecoverable(20, now, tx, afterId);
          const committed: { operation: AiOperation; action: RecoveryAction }[] = [];
          for (const operation of rows) {
            try {
              const action = await tx.transaction(async (savepoint) => {
                if (operation.deadlineAt.getTime() <= Date.now()) {
                  await this.recovery.timeout(operation, savepoint);
                  return 'timed_out' as const;
                }
                return this.recovery.requeue(
                  operation,
                  { expectedAttempts: operation.attempts, delayMs: 0 },
                  savepoint,
                );
              });
              committed.push({ operation, action });
            } catch {
              this.logger.error(this.context(operation), 'Operation recovery failed');
            }
          }
          return { actions: committed, last: rows.at(-1), count: rows.length };
        });
        const { actions } = batch;
        for (const { operation, action } of actions) {
          this.logger.info({ ...this.context(operation), action }, 'Operation recovered');
        }
        // External cancellation must never hold database locks or undo a committed timeout.
        await Promise.all(
          actions.map(async ({ operation, action }) => {
            if (action !== 'timed_out' || !operation.aiOperationId || this.shutdown.signal.aborted)
              return;
            try {
              const status = await this.ai.cancel(
                operation.aiOperationId,
                this.shutdown.signal,
                ...contentRoute(operation.type),
              );
              await this.usage.fromStatus(operation, status);
            } catch {
              /* Local timeout is final. */
            }
          }),
        );
        // Failed rows cannot starve later candidates.
        if (batch.count < 20 || !batch.last) break;
        afterId = batch.last.id;
      }
      await this.redispatchLost(now);
    } catch {
      this.logger.error('Operation recovery sweep failed');
    }
  }

  private async redispatchLost(now: Date) {
    let afterId: string | undefined;
    while (!this.isStopping()) {
      const rows = await this.claims.listLostQueueCandidates(
        20,
        now,
        this.config.OPERATION_LEASE_MS,
        this.db,
        afterId,
      );
      for (const operation of rows) {
        if (this.isStopping()) return;
        const jobId = operationJobId(operation.id, operation.attempts);
        try {
          // Redis checks and removals must finish before taking any database row lock.
          const state = await this.queue.jobState(jobId);
          if (state && state !== 'completed' && state !== 'failed') continue;
          if (state) await this.queue.removeJob(jobId);
        } catch {
          // One Redis failure ends this sweep's queue scan, avoiding one error per candidate.
          this.logger.error(this.context(operation), 'Operation queue reconciliation failed');
          return;
        }
        if (this.isStopping()) return;
        try {
          const redispatched = await this.db.transaction(async (tx) => {
            const current = await this.claims.claimLostQueueCandidate(
              operation.brandId,
              operation.id,
              operation.attempts,
              new Date(),
              this.config.OPERATION_LEASE_MS,
              tx,
            );
            if (!current) return;
            await this.outbox.insert(current.brandId, { operationId: current.id }, tx);
            return current;
          });
          if (redispatched)
            this.logger.info(
              { ...this.context(redispatched), action: 'redispatched' },
              'Operation recovered',
            );
        } catch {
          this.logger.error(this.context(operation), 'Operation recovery failed');
        }
      }
      // Healthy queue jobs also advance the cursor so later missing jobs are still examined.
      const last = rows.at(-1);
      if (rows.length < 20 || !last) break;
      afterId = last.id;
    }
  }

  private isStopping() {
    return this.shutdown.signal.aborted;
  }

  private context(operation: AiOperation) {
    return {
      brand_id: operation.brandId,
      operation_id: operation.id,
      request_id: operation.requestId,
    };
  }
}
