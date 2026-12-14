import { setTimeout as sleep } from 'node:timers/promises';
import { Inject, Injectable } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';
import { InvalidStateTransitionError } from '../../common/errors/persistence.errors.js';
import { APP_CONFIG } from '../../config/config.js';
import type { AppConfig } from '../../config/config.js';
import { AiOperationsRepository } from '../ai-operations.repository.js';
import type { AiOperation } from '../ai-operations.repository.js';
import { InputSnapshotsRepository } from '../input-snapshots.repository.js';
import {
  AiServiceClient,
  AiServiceError,
  AiTransportError,
  contentRoute,
} from './ai-service.client.js';
import { needsInputItems } from './needs-input.js';
import { buildOperationRequest, validateResult } from './operation-contract.js';
import { OperationHandlerRegistry } from './operation-handler.js';
import { OperationRecoveryService } from './operation-recovery.service.js';
import { OperationResultsService } from './operation-results.service.js';
import { OperationUsageRecorder } from './operation-usage.recorder.js';
import {
  INITIAL_TRANSPORT_BACKOFF_MS,
  nextTransportBackoff,
  transientBackoff,
} from './recovery-policy.js';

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
class LostRunError extends Error {}
class CancelledRunError extends Error {}
class DeadlineError extends Error {}
interface Run {
  operation: AiOperation;
  aiOperationId?: string;
  signal: AbortSignal;
  /** Transport values (storage keys) the AI service must never echo back. */
  secrets?: readonly string[];
}

function containsSecret(run: Run, response: object) {
  if (!run.secrets?.length) return false;
  const json = JSON.stringify(response);
  return run.secrets.some((key) => json.includes(JSON.stringify(key).slice(1, -1)));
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
    private readonly recovery: OperationRecoveryService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly handlers: OperationHandlerRegistry,
    private readonly usage: OperationUsageRecorder,
  ) {}

  stop() {
    this.shutdown.abort(new WorkerShutdownError());
  }

  async run({ brandId, operationId }: OperationJob) {
    let operation: AiOperation | undefined;
    let run: Run | undefined;
    let stopLease: (() => Promise<void>) | undefined;
    const lost = new AbortController();
    const signal = AbortSignal.any([this.shutdownSignal, lost.signal]);
    try {
      operation = await this.operations.getById(brandId, operationId);
      if (operation?.state !== 'queued') return;
      signal.throwIfAborted();
      if (Date.now() >= operation.deadlineAt.getTime()) {
        await this.recovery.timeout(operation);
        if (operation.aiOperationId)
          await this.cancelBestEffort(operation, operation.aiOperationId);
        return;
      }
      operation = await this.operations.transition(brandId, operationId, 'queued', 'running');
      run = { operation, aiOperationId: operation.aiOperationId ?? undefined, signal };
      stopLease = this.startLease(operation, lost);
      try {
        await this.execute(run);
      } catch (error) {
        signal.throwIfAborted();
        if (
          error instanceof DeadlineError ||
          (error instanceof AiServiceError && Date.now() >= operation.deadlineAt.getTime())
        ) {
          await this.results.fail(operation, { code: 'timeout' });
          if (run.aiOperationId) await this.cancelBestEffort(operation, run.aiOperationId);
        } else if (error instanceof AiServiceError) {
          if (error.retryable) {
            await this.recovery.requeue(operation, {
              expectedAttempts: operation.attempts,
              delayMs: transientBackoff(operation.attempts),
            });
          } else await this.failAi(run, error.code, error.retryable, error.details);
        } else throw error;
      }
    } catch (error) {
      const context = {
        brand_id: brandId,
        operation_id: operationId,
        request_id: operation?.requestId,
      };
      if (this.shutdownSignal.aborted) {
        this.logger.info(context, shutdownMessage);
        this.shutdownSignal.throwIfAborted();
      }
      if (
        error instanceof LostRunError ||
        error instanceof InvalidStateTransitionError ||
        error instanceof CancelledRunError
      ) {
        this.logger.info(context, 'Operation run no longer owns the operation');
        // Lease/fence loss must not cancel the successor's AI work.
        if (
          run?.aiOperationId &&
          (error instanceof CancelledRunError ||
            (await this.isCancelled(brandId, operationId).catch(() => false)))
        ) {
          await this.cancelBestEffort(run.operation, run.aiOperationId);
        }
        return;
      }
      this.failUnexpected(context);
    } finally {
      await stopLease?.();
      if (this.shutdownSignal.aborted && run) {
        await this.operations
          .releaseLease(brandId, operationId, run.operation.attempts)
          .catch(() => false);
      }
    }
  }

  private startLease(operation: AiOperation, lost: AbortController) {
    let renewal: Promise<void> | undefined;
    let expiresAt = operation.leaseExpiresAt?.getTime() ?? Date.now();
    let reportedFailure = false;
    let stopped = false;
    let expiryTimer: NodeJS.Timeout;
    const scheduleExpiry = () => {
      clearTimeout(expiryTimer);
      expiryTimer = setTimeout(
        () => {
          lost.abort(new LostRunError());
        },
        Math.max(0, expiresAt - Date.now()),
      );
    };
    scheduleExpiry();
    const timer = setInterval(() => {
      if (renewal || lost.signal.aborted) return;
      if (Date.now() >= expiresAt) {
        lost.abort(new LostRunError());
        return;
      }
      const until = new Date(Date.now() + this.config.OPERATION_LEASE_MS);
      renewal = this.operations
        .renewLease(operation.brandId, operation.id, operation.attempts, until)
        .then((updated) => {
          if (!updated) lost.abort(new LostRunError());
          else if (!stopped && !lost.signal.aborted) {
            expiresAt = until.getTime();
            reportedFailure = false;
            scheduleExpiry();
          }
        })
        .catch(() => {
          if (Date.now() >= expiresAt) lost.abort(new LostRunError());
          else if (!reportedFailure) {
            reportedFailure = true;
            this.logger.error(
              {
                brand_id: operation.brandId,
                operation_id: operation.id,
                request_id: operation.requestId,
              },
              'Operation lease renewal failed',
            );
          }
        })
        .finally(() => {
          renewal = undefined;
        });
    }, this.config.OPERATION_LEASE_MS / 4);
    return async () => {
      stopped = true;
      clearInterval(timer);
      clearTimeout(expiryTimer);
      await renewal;
    };
  }

  private async execute(run: Run) {
    const { operation, signal } = run;
    const { brandId, id, attempts } = operation;
    const snapshot = await this.snapshots.getById(brandId, operation.snapshotId);
    const handler = this.handlers.get(operation.type);
    // Transport data such as storage keys is derived from the pinned revisions. It stays out
    // of operation snapshots and hashes, like the signed URLs used by ingestion.
    const transport =
      snapshot && handler?.loadTransport
        ? await handler.loadTransport(operation, snapshot, Boolean(run.aiOperationId))
        : undefined;
    run.secrets = transport?.secrets ?? [];
    await this.checkCancellation(run);
    const built = snapshot
      ? buildOperationRequest(handler, operation, snapshot, transport?.data)
      : undefined;
    if (!snapshot || !built || 'refused' in built) {
      const refused = built && 'refused' in built ? built.refused : 'snapshot_missing';
      this.logger.error(
        {
          brand_id: brandId,
          operation_id: id,
          request_id: operation.requestId,
          reason: refused,
        },
        'Operation request refused',
      );
      await this.results.fail(operation, { code: 'internal', refused });
      return;
    }
    const { request } = built;

    if (!run.aiOperationId) {
      const submission = await this.call(run, (callSignal) => this.ai.submit(request, callSignal));
      run.aiOperationId = submission.operation_id;
      signal.throwIfAborted();
      await this.operations.saveRunningStep(
        brandId,
        id,
        { step: 'submitted', aiOperationId: run.aiOperationId },
        attempts,
      );
    }
    signal.throwIfAborted();
    await handler?.afterSubmit?.(operation);
    await this.operations.saveRunningStep(brandId, id, { step: 'checking' }, attempts);
    if (!(await this.checkStatus(run, run.aiOperationId))) return;

    // Preserve MI-006: accept a terminal status returned by the in-flight poll at the deadline.
    const aiOperationId = run.aiOperationId;
    const envelope = await this.call(
      run,
      (callSignal) => this.ai.result(aiOperationId, callSignal, ...contentRoute(operation.type)),
      true,
    );
    signal.throwIfAborted();
    if (containsSecret(run, envelope)) {
      await this.results.fail(operation, {
        code: 'invalid_content',
        details: {
          errors: [
            { path: '', message: 'must not echo a source storage key', keyword: 'semantic' },
          ],
          output: null,
        },
      });
      return;
    }
    const result = validateResult(handler, envelope, request, aiOperationId, built.context);
    if (!result.valid) {
      await this.results.fail(operation, result);
      return;
    }
    try {
      await this.operations.saveRunningStep(brandId, id, { step: 'accepting' }, attempts);
    } catch (error) {
      // An ingestion result already fetched at cancellation is still recorded as stale by accept.
      if (!(error instanceof InvalidStateTransitionError) || !handler?.acceptsLateCancelledResult)
        throw error;
    }
    signal.throwIfAborted();
    await this.results.accept(operation, snapshot.dependsOn, result);
  }

  private async checkStatus(run: Run, aiOperationId: string) {
    let delay = INITIAL_STATUS_BACKOFF_MS;
    for (;;) {
      const status = await this.call(run, (signal) =>
        this.ai.status(aiOperationId, signal, ...contentRoute(run.operation.type)),
      );
      // Saved before the result is fetched, so a result the API rejects still counts (D-49).
      await this.usage.fromStatus(run.operation, status);
      if (status.state === 'succeeded') return true;
      if (status.state === 'failed') {
        await this.failAi(run, status.error.code, status.error.retryable, status.error.details);
        return false;
      }
      if (status.state === 'cancelled') {
        await this.failAi(run, 'cancelled', false);
        return false;
      }
      await this.wait(run, delay);
      delay = nextStatusBackoff(delay);
    }
  }

  private async call<T>(
    run: Run,
    invoke: (signal: AbortSignal) => Promise<T>,
    completed = false,
  ): Promise<T> {
    let delay = INITIAL_TRANSPORT_BACKOFF_MS;
    let first = true;
    for (;;) {
      await this.checkCancellation(run);
      const remaining = run.operation.deadlineAt.getTime() - Date.now();
      if (remaining <= 0 && !(completed && first)) throw new DeadlineError();
      const deadline = remaining > 0 ? AbortSignal.timeout(remaining) : undefined;
      // If a terminal status arrived at the boundary, the first result fetch keeps the client's
      // normal call timeout. A lost response still retries only within the operation deadline.
      const signal = deadline ? AbortSignal.any([run.signal, deadline]) : run.signal;
      try {
        const result = await invoke(signal);
        run.signal.throwIfAborted();
        return result;
      } catch (error) {
        run.signal.throwIfAborted();
        if (deadline?.aborted) throw new DeadlineError();
        if (!(error instanceof AiTransportError)) throw error;
        await this.wait(run, delay);
        delay = nextTransportBackoff(delay);
        first = false;
      }
    }
  }

  private async wait(run: Run, delay: number) {
    const remaining = run.operation.deadlineAt.getTime() - Date.now();
    if (remaining <= 0) throw new DeadlineError();
    await sleep(Math.min(delay, remaining), undefined, { signal: run.signal });
    run.signal.throwIfAborted();
  }

  private async checkCancellation(run: Run) {
    run.signal.throwIfAborted();
    const cancelled = await this.isCancelled(run.operation.brandId, run.operation.id);
    run.signal.throwIfAborted();
    if (cancelled) throw new CancelledRunError();
  }

  private async isCancelled(brandId: string, id: string) {
    return (await this.operations.getById(brandId, id))?.state === 'cancelled';
  }

  private async cancelBestEffort(operation: AiOperation, id: string) {
    try {
      const status = await this.ai.cancel(id, this.shutdownSignal, ...contentRoute(operation.type));
      await this.usage.fromStatus(operation, status);
    } catch {
      // The local operation is terminal; cancellation must never hold a slot for retries.
    }
  }

  private failAi(run: Run, code: string, retryable: boolean, details?: unknown) {
    if (containsSecret(run, { code, details })) {
      code = 'invalid_response';
      details = undefined;
    }
    const asked = code === 'needs_input' ? needsInputItems(details) : [];
    return this.results.fail(run.operation, {
      code: 'ai_failed',
      details: { code, retryable, ...(asked.length > 0 ? { needs_input: asked } : {}) },
    });
  }

  private failUnexpected(context: {
    brand_id: string;
    operation_id: string;
    request_id?: string;
  }): never {
    this.logger.error({ ...context, error_code: 'internal' }, 'Operation job failed');
    // BullMQ persists thrown messages and stacks; never store SQL or input from an unexpected error.
    throw new Error('Operation job failed');
  }
}
