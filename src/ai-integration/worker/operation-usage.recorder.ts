import { Injectable } from '@nestjs/common';
import type { OperationStatus } from '@elcode-org/contracts';
import { PinoLogger } from 'nestjs-pino';
import type { AiOperation } from '../ai-operations.repository.js';
import { OperationUsageRepository } from '../operation-usage.repository.js';
import { checkUsage } from '../operation-usage.rules.js';

type Operation = Pick<AiOperation, 'brandId' | 'id' | 'requestId'>;

/**
 * Saves the usage an AI service reports with a finished status (D-49). Usage is a record of what
 * was spent, never part of the outcome: a problem here is logged and the operation goes on.
 */
@Injectable()
export class OperationUsageRecorder {
  constructor(
    private readonly usage: OperationUsageRepository,
    private readonly logger: PinoLogger,
  ) {}

  async fromStatus(operation: Operation, status: OperationStatus) {
    if (!status.usage || status.state === 'queued' || status.state === 'running') return;
    const context = {
      brand_id: operation.brandId,
      operation_id: operation.id,
      request_id: operation.requestId,
    };
    const checked = checkUsage(status.usage);
    if (!checked.valid) {
      this.logger.warn({ ...context, reason: checked.reason }, 'AI usage rejected');
      return;
    }
    try {
      await this.usage.record(operation.brandId, operation.id, checked.durationMs, checked.entries);
    } catch {
      this.logger.error(context, 'Saving AI usage failed');
    }
  }
}
