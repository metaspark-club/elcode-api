import { setTimeout as sleep } from 'node:timers/promises';
import { Injectable } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';
import { InvalidStateTransitionError } from '../../common/errors/persistence.errors.js';
import { AiOperationsRepository } from '../ai-operations.repository.js';
import type { AiOperation } from '../ai-operations.repository.js';
import { InputSnapshotsRepository } from '../input-snapshots.repository.js';
import { AiServiceClient, AiServiceError, AiTransportError } from './ai-service.client.js';
import { buildOperationRequest, validateResult } from './operation-contract.js';
import { OperationResultsService } from './operation-results.service.js';

export const INITIAL_STATUS_BACKOFF_MS = 250;
const MAX_STATUS_BACKOFF_MS = 5_000;

export interface OperationJob {
  operationId: string;
  brandId: string;
}

export function nextStatusBackoff(delay: number) {
  return Math.min(delay * 2, MAX_STATUS_BACKOFF_MS);
}

const shutdownMessage = 'Operation job interrupted by worker shutdown';

class WorkerShutdownError extends Error {
  constructor() {
    super(shutdownMessage);
    this.name = 'WorkerShutdownError';
  }
}

@Injectable()
export class OperationJobProcessor {
  private readonly shutdown = new AbortController();
  readonly shutdownSignal = this.shutdown.signal;

  constructor(
    private readonly operations: AiOperationsRepository,
    private readonly snapshots: InputSnapshotsRepository,
    private readonly ai: AiServiceClient,
    private readonly results: OperationResultsService,
    private readonly logger: PinoLogger,
  ) {}

  stop() {
    this.shutdown.abort(new WorkerShutdownError());
  }

  async run({ brandId, operationId }: OperationJob) {
    let requestId: string | undefined;
    let aiOperationId: string | undefined;
    try {
      const queued = await this.operations.getById(brandId, operationId);
      if (queued?.state !== 'queued') return;
      requestId = queued.requestId;
      this.shutdownSignal.throwIfAborted();
      const operation = await this.operations.transition(brandId, operationId, 'queued', 'running');
      try {
        const snapshot = await this.snapshots.getById(brandId, operation.snapshotId);
        this.shutdownSignal.throwIfAborted();
        const cancelled = await this.isCancelled(brandId, operationId);
        this.shutdownSignal.throwIfAborted();
        if (cancelled) return;
        const request = snapshot && buildOperationRequest(operation, snapshot);
        if (!snapshot || !request) {
          await this.results.fail(operation, { code: 'internal' });
          return;
        }

        const submission = await this.ai.submit(request, this.shutdownSignal);
        this.shutdownSignal.throwIfAborted();
        aiOperationId = submission.operation_id;
        await this.operations.saveRunningStep(brandId, operationId, {
          step: 'submitted',
          aiOperationId,
        });
        this.shutdownSignal.throwIfAborted();
        await this.operations.saveRunningStep(brandId, operationId, { step: 'checking' });
        if (!(await this.checkStatus(operation, aiOperationId))) return;

        const envelope = await this.ai.result(aiOperationId, this.shutdownSignal);
        this.shutdownSignal.throwIfAborted();
        const result = validateResult(envelope, request, aiOperationId);
        if (!result.valid) {
          await this.results.fail(operation, result);
          return;
        }
        await this.operations.saveRunningStep(brandId, operationId, { step: 'accepting' });
        this.shutdownSignal.throwIfAborted();
        await this.results.accept(operation, snapshot.dependsOn, result);
      } catch (error) {
        this.shutdownSignal.throwIfAborted();
        if (!(error instanceof AiServiceError) || error.retryable) throw error;
        await this.failAi(operation, error.code, error.retryable);
      }
    } catch (error) {
      const cancelled =
        error instanceof InvalidStateTransitionError &&
        !this.shutdownSignal.aborted &&
        (await this.isCancelled(brandId, operationId).catch(() => false));
      const context = { brand_id: brandId, operation_id: operationId, request_id: requestId };
      if (this.shutdownSignal.aborted) {
        this.logger.info(context, shutdownMessage);
        this.shutdownSignal.throwIfAborted();
      }
      if (cancelled) {
        if (aiOperationId) await this.cancelBestEffort(aiOperationId);
        return;
      }
      if (error instanceof AiTransportError || error instanceof AiServiceError) {
        this.logger.error({ ...context, error_code: error.code }, 'AI service call failed');
        throw error;
      }
      this.failUnexpected(context);
    }
  }

  private async checkStatus(operation: AiOperation, aiOperationId: string): Promise<boolean> {
    const deadline = operation.deadlineAt.getTime();
    let delay = INITIAL_STATUS_BACKOFF_MS;
    while (Date.now() < deadline) {
      this.shutdownSignal.throwIfAborted();
      const cancelled = await this.isCancelled(operation.brandId, operation.id);
      this.shutdownSignal.throwIfAborted();
      if (cancelled) {
        await this.cancelBestEffort(aiOperationId);
        return false;
      }
      if (Date.now() >= deadline) break;
      const status = await this.ai.status(aiOperationId, this.shutdownSignal);
      this.shutdownSignal.throwIfAborted();
      if (status.state === 'succeeded') return true;
      if (status.state === 'failed') {
        await this.failAi(operation, status.error.code, status.error.retryable);
        return false;
      }
      if (status.state === 'cancelled') {
        await this.failAi(operation, 'cancelled', false);
        return false;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await sleep(Math.min(delay, remaining), undefined, { signal: this.shutdownSignal });
      delay = nextStatusBackoff(delay);
    }
    this.shutdownSignal.throwIfAborted();
    await this.results.fail(operation, { code: 'timeout' });
    return false;
  }

  private async isCancelled(brandId: string, operationId: string) {
    return (await this.operations.getById(brandId, operationId))?.state === 'cancelled';
  }

  private async cancelBestEffort(aiOperationId: string) {
    try {
      await this.ai.cancel(aiOperationId, this.shutdownSignal);
    } catch {
      // The local cancellation is already final.
    }
  }

  private failAi(operation: AiOperation, code: string, retryable: boolean) {
    return this.results.fail(operation, { code: 'ai_failed', details: { code, retryable } });
  }

  private failUnexpected(context: {
    brand_id: string;
    operation_id: string;
    request_id?: string;
  }): never {
    this.logger.error({ ...context, error_code: 'internal' }, 'Operation job failed');
    // BullMQ persists the thrown message and stack. Database errors can contain SQL and input.
    throw new Error('Operation job failed');
  }
}
