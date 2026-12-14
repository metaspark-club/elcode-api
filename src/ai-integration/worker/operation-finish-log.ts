import { Inject, Injectable } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';
import { DATABASE } from '../../db/db.js';
import type { Db } from '../../db/db.js';
import { AiOperationsRepository } from '../ai-operations.repository.js';
import type { AiOperation } from '../ai-operations.repository.js';
import { OperationUsageRepository } from '../operation-usage.repository.js';
import { operationDurations, summarizeUsage } from '../operation-usage.rules.js';
import type { UsageRow } from '../operation-usage.rules.js';

const POLL_MS = 1_000;
const BATCH = 50;
/** How long a finished operation without usage waits for a late cancel reply's usage. */
export const USAGE_WAIT_MS = 30_000;

/** The fields of an operation's finish line: identifiers, outcome, time and usage, no content. */
export function finishLogFields(operation: AiOperation, usage: readonly UsageRow[]) {
  const durations = operationDurations(operation);
  const summary = summarizeUsage(operation.aiDurationMs, usage);
  return {
    brand_id: operation.brandId,
    operation_id: operation.id,
    request_id: operation.requestId,
    operation_type: operation.type,
    state: operation.state,
    failure_code: operation.failureCode,
    attempts: operation.attempts,
    total_ms: durations.totalMs,
    processing_ms: durations.processingMs,
    ai_ms: durations.aiMs,
    usage_reported: summary.reported,
    cost_complete: summary.complete,
    requests: summary.requests,
    unpriced_requests: summary.unpricedRequests,
    input_tokens: summary.inputTokens,
    output_tokens: summary.outputTokens,
    cost: summary.cost,
  };
}

/**
 * Writes one `AI operation finished` line per finished operation (D-49), whichever process
 * finished it: the worker, the reaper or a cancel in the API. Each operation is marked in Postgres
 * and logged after that commits, so a line is never written for a finish that rolled back.
 */
@Injectable()
export class OperationFinishLog {
  private timer?: NodeJS.Timeout;
  private inFlight?: Promise<void>;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    private readonly operations: AiOperationsRepository,
    private readonly usage: OperationUsageRepository,
    private readonly logger: PinoLogger,
  ) {}

  start() {
    this.timer ??= setInterval(() => {
      void this.sweep();
    }, POLL_MS);
  }

  async stop() {
    clearInterval(this.timer);
    this.timer = undefined;
    await this.inFlight;
  }

  sweep() {
    this.inFlight ??= this.logFinished().finally(() => {
      this.inFlight = undefined;
    });
    return this.inFlight;
  }

  private async logFinished() {
    try {
      for (;;) {
        const finished = await this.db.transaction((tx) =>
          this.operations.claimUnloggedFinishes(BATCH, USAGE_WAIT_MS, tx),
        );
        for (const operation of finished) {
          const usage = await this.usage
            .listForOperations(operation.brandId, [operation.id])
            .catch(() => undefined);
          if (usage) this.logger.info(finishLogFields(operation, usage), 'AI operation finished');
          else
            this.logger.error(
              { brand_id: operation.brandId, operation_id: operation.id },
              'AI operation finished; its usage could not be read',
            );
        }
        if (finished.length < BATCH) return;
      }
    } catch {
      this.logger.error('Operation finish log sweep failed');
    }
  }
}
