import { setImmediate as nextTurn, setTimeout as sleep } from 'node:timers/promises';
import type { OperationStatus } from '@elcode-org/contracts';
import { Test } from '@nestjs/testing';
import { PinoLogger } from 'nestjs-pino';
import { AiOperationsRepository } from '../src/ai-integration/ai-operations.repository.js';
import type { AiOperation } from '../src/ai-integration/ai-operations.repository.js';
import { InputSnapshotsRepository } from '../src/ai-integration/input-snapshots.repository.js';
import {
  AiServiceClient,
  AiServiceError,
  AiTransportError,
} from '../src/ai-integration/worker/ai-service.client.js';
import { OperationRecoveryService } from '../src/ai-integration/worker/operation-recovery.service.js';
import { InvalidStateTransitionError } from '../src/common/errors/persistence.errors.js';
import { validateResultEnvelope } from '../src/ai-integration/worker/operation-contract.js';
import { echoHandler } from '../src/ai-integration/worker/echo.handler.js';
import { OperationHandlerRegistry } from '../src/ai-integration/worker/operation-handler.js';
import { OperationJobProcessor } from '../src/ai-integration/worker/operation-job.processor.js';
import { OperationQueue } from '../src/ai-integration/worker/operation-queue.js';
import { OperationResultsService } from '../src/ai-integration/worker/operation-results.service.js';
import { OperationUsageRecorder } from '../src/ai-integration/worker/operation-usage.recorder.js';
import { OperationUsageRepository } from '../src/ai-integration/operation-usage.repository.js';
import { APP_CONFIG, parseConfig } from '../src/config/config.js';
import { EL_OS_BRAND_ID } from '../src/db/seed-data.js';
import { validEnv } from './fixtures.js';

const { jest } = import.meta;
const job = { brandId: EL_OS_BRAND_ID, operationId: '019a8f00-0000-7000-8000-000000000002' };
const requestId = '019a8f00-0000-7000-8000-000000000003';
const snapshotId = '019a8f00-0000-7000-8000-000000000004';
const aiOperationId = 'ai-echo';
const input = { message: 'exact echo' };
const inputHash = 'a'.repeat(64);
const identity = { schema_version: 2 as const, operation_id: aiOperationId, request_id: requestId };
const result = validateResultEnvelope({
  ...identity,
  brand_id: job.brandId,
  operation_type: 'system.echo',
  snapshot_id: snapshotId,
  input_hash: `sha256:${inputHash}`,
  output: input,
  provenance: { prompt_version: null, model: null, pipeline_version: 'test' },
});

const operations = {
  getById: jest.fn<Promise<AiOperation | undefined>, [string, string]>(),
  transition: jest.fn<Promise<AiOperation>, [string, string, string, string]>(),
  saveRunningStep: jest.fn(),
  renewLease: jest.fn(),
  releaseLease: jest.fn(),
};
const getSnapshot = jest.fn<
  ReturnType<InputSnapshotsRepository['getById']>,
  Parameters<InputSnapshotsRepository['getById']>
>();
const ai = {
  submit: jest.fn<ReturnType<AiServiceClient['submit']>, Parameters<AiServiceClient['submit']>>(),
  status: jest.fn<Promise<OperationStatus>, []>(),
  result: jest.fn(),
  cancel: jest.fn(),
};
const results = { fail: jest.fn(), accept: jest.fn() };
const recovery = { requeue: jest.fn(), timeout: jest.fn() };
const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
const usageRepository = { record: jest.fn() };
const usageEntry = {
  kind: 'text' as const,
  model: 'model-a',
  requests: 3,
  unpriced_requests: 0,
  input_tokens: 900,
  output_tokens: 120,
  cost: '0.031',
  currency: 'EGP',
};
const usage = { duration_ms: 4200, entries: [usageEntry] };
// A timer may fire up to 1 ms early as measured by Date.now(); allow a little more.
const TIMER_SLACK_MS = 5;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

describe('operation job lifecycle', () => {
  let processor: OperationJobProcessor;
  let queue: OperationQueue | undefined;
  let createQueue: () => OperationQueue;
  let operation: AiOperation;

  beforeEach(async () => {
    queue = undefined;
    const now = new Date();
    operation = {
      id: job.operationId,
      brandId: job.brandId,
      requestId,
      snapshotId,
      inputHash,
      type: 'system.echo',
      state: 'running',
      step: null,
      aiOperationId: null,
      attempts: 1,
      nextAttemptAt: null,
      leaseExpiresAt: new Date(now.getTime() + 1000),
      deadlineAt: new Date(now.getTime() + 600_000),
      failureCode: null,
      failureReason: null,
      firstStartedAt: null,
      aiDurationMs: null,
      finishLoggedAt: null,
      startedAt: now,
      finishedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    operations.getById
      .mockReset()
      .mockResolvedValue(operation)
      .mockResolvedValueOnce({
        ...operation,
        state: 'queued',
      });
    operations.transition.mockResolvedValue(operation);
    operations.renewLease.mockReset().mockResolvedValue(true);
    operations.releaseLease.mockResolvedValue(true);
    getSnapshot.mockReset().mockResolvedValue({
      id: snapshotId,
      brandId: job.brandId,
      input,
      inputHash,
      dependsOn: [],
      createdAt: now,
      updatedAt: now,
    });
    ai.submit.mockResolvedValue({ ...identity, created: true, state: 'queued' });
    ai.result.mockResolvedValue(result);
    ai.status.mockReset();
    const module = await Test.createTestingModule({
      providers: [
        OperationJobProcessor,
        { provide: AiOperationsRepository, useValue: operations },
        { provide: InputSnapshotsRepository, useValue: { getById: getSnapshot } },
        { provide: AiServiceClient, useValue: ai },
        { provide: OperationResultsService, useValue: results },
        { provide: OperationRecoveryService, useValue: recovery },
        {
          provide: OperationHandlerRegistry,
          useValue: new OperationHandlerRegistry([echoHandler]),
        },
        { provide: APP_CONFIG, useValue: parseConfig({ ...validEnv, OPERATION_LEASE_MS: '1000' }) },
        { provide: PinoLogger, useValue: logger },
        OperationUsageRecorder,
        { provide: OperationUsageRepository, useValue: usageRepository },
      ],
    }).compile();
    usageRepository.record.mockReset().mockResolvedValue(true);
    processor = module.get(OperationJobProcessor);
    createQueue = () =>
      new OperationQueue(
        parseConfig({ ...validEnv, REDIS_URL: 'redis://127.0.0.1:1' }),
        processor,
        module.get(PinoLogger),
      );
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await queue?.close();
  });

  it('interrupts the polling sleep on close and preserves the checking step', async () => {
    queue = createQueue();
    const checked = deferred<undefined>();
    ai.status.mockImplementation(() => {
      checked.resolve(undefined);
      return Promise.resolve({ ...identity, state: 'running' });
    });

    const running = processor.run(job);
    const rejected = expect(running).rejects.toMatchObject({
      name: 'WorkerShutdownError',
      message: 'Operation job interrupted by worker shutdown',
    });
    await checked.promise;
    await nextTurn();
    await queue.close();
    const timeout = new AbortController();
    try {
      await Promise.race([
        rejected,
        sleep(150, undefined, { signal: timeout.signal }).then(() => {
          throw new Error('Polling sleep did not stop promptly');
        }),
      ]);
    } finally {
      timeout.abort();
    }

    expect(operations.transition).toHaveBeenCalledTimes(1);
    expect(operations.saveRunningStep).toHaveBeenLastCalledWith(
      job.brandId,
      job.operationId,
      {
        step: 'checking',
      },
      operation.attempts,
    );
    expect(operations.releaseLease).toHaveBeenCalledWith(
      job.brandId,
      job.operationId,
      operation.attempts,
    );
    expect(ai.status).toHaveBeenCalledTimes(1);
    expect(ai.cancel).not.toHaveBeenCalled();
    expect(results.fail).not.toHaveBeenCalled();
    expect(results.accept).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith(
      { brand_id: job.brandId, operation_id: job.operationId, request_id: requestId },
      'Operation job interrupted by worker shutdown',
    );
  });

  it('does not submit after shutdown begins while the snapshot is loading', async () => {
    queue = createQueue();
    const entered = deferred<undefined>();
    const load = deferred<Awaited<ReturnType<InputSnapshotsRepository['getById']>>>();
    getSnapshot.mockImplementationOnce(() => {
      entered.resolve(undefined);
      return load.promise;
    });
    const running = processor.run(job);
    const rejected = expect(running).rejects.toMatchObject({ name: 'WorkerShutdownError' });
    await entered.promise;
    await queue.close();
    load.resolve(undefined);
    await rejected;
    expect(ai.submit).not.toHaveBeenCalled();
    expect(results.fail).not.toHaveBeenCalled();
  });

  it.each(['succeeded', 'failed', 'cancelled', 'running'] as const)(
    'handles %s when the deadline passes during the status call',
    async (state) => {
      // The mocked clock jumps near the deadline before the queued-to-running claim.
      operation.leaseExpiresAt = new Date(operation.deadlineAt.getTime() + 1000);
      const clock = jest.spyOn(Date, 'now').mockReturnValue(operation.deadlineAt.getTime() - 1);
      ai.status.mockImplementationOnce(() => {
        clock.mockReturnValue(operation.deadlineAt.getTime());
        return Promise.resolve(
          state === 'failed'
            ? {
                ...identity,
                state,
                error: { code: 'remote_failure', message: 'Hidden', retryable: false },
              }
            : { ...identity, state },
        );
      });
      if (state === 'succeeded') {
        ai.result.mockImplementationOnce(async (_id: string, signal?: AbortSignal) => {
          await sleep(10);
          signal?.throwIfAborted();
          return result;
        });
      }
      await processor.run(job);
      if (state === 'succeeded') {
        expect(results.accept).toHaveBeenCalledTimes(1);
        expect(results.fail).not.toHaveBeenCalled();
      } else {
        expect(results.accept).not.toHaveBeenCalled();
        expect(results.fail).toHaveBeenCalledWith(
          operation,
          state === 'running'
            ? { code: 'timeout' }
            : {
                code: 'ai_failed',
                details: { code: state === 'failed' ? 'remote_failure' : state, retryable: false },
              },
        );
      }
    },
  );

  it.each(['submit', 'status', 'result'] as const)(
    'retries a %s transport failure within one run using the unchanged request ID',
    async (method) => {
      ai.status.mockResolvedValue({ ...identity, state: 'succeeded' });
      ai[method].mockRejectedValueOnce(new AiTransportError('transport_error'));
      await processor.run(job);
      expect(ai[method]).toHaveBeenCalledTimes(2);
      if (method === 'submit')
        expect(ai.submit.mock.calls[0]?.[0]).toEqual(ai.submit.mock.calls[1]?.[0]);
      expect(operations.transition).toHaveBeenCalledTimes(1);
      expect(recovery.requeue).not.toHaveBeenCalled();
      expect(results.accept).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['submit', 'status', 'result'] as const)(
    'fails permanently for a nonretryable %s call error',
    async (method) => {
      ai.status.mockResolvedValue({ ...identity, state: 'succeeded' });
      ai[method].mockRejectedValueOnce(new AiServiceError('invalid_request', false, 400));
      await processor.run(job);
      expect(results.fail).toHaveBeenCalledWith(operation, {
        code: 'ai_failed',
        details: { code: 'invalid_request', retryable: false },
      });
      expect(recovery.requeue).not.toHaveBeenCalled();
    },
  );

  it('keeps the items a needs_input failure asks for, trimmed and capped', async () => {
    const asked = [
      ' s4.ctas ',
      '',
      42,
      'x'.repeat(250),
      ...Array.from({ length: 30 }, (_, i) => `k${String(i)}`),
    ];
    ai.status.mockResolvedValue({
      ...identity,
      state: 'failed',
      error: {
        code: 'needs_input',
        message: 'Hidden',
        retryable: false,
        details: { needs_input: asked },
      },
    });
    await processor.run(job);
    const calls = results.fail.mock.calls as [
      unknown,
      { details: { code: string; needs_input: string[] } },
    ][];
    const failure = calls[0]?.[1];
    if (!failure) throw new Error('Not failed');
    expect(failure.details.code).toBe('needs_input');
    expect(failure.details.needs_input).toHaveLength(20);
    expect(failure.details.needs_input[0]).toBe('s4.ctas');
    expect(failure.details.needs_input[1]).toHaveLength(200);
  });

  it('keeps needs_input items from a call error', async () => {
    ai.submit.mockRejectedValueOnce(
      new AiServiceError('needs_input', false, 422, { needs_input: ['s3.segments'] }),
    );
    await processor.run(job);
    expect(results.fail).toHaveBeenCalledWith(operation, {
      code: 'ai_failed',
      details: { code: 'needs_input', retryable: false, needs_input: ['s3.segments'] },
    });
  });

  it('fails a refused request as internal, naming the reason without input contents', async () => {
    getSnapshot.mockResolvedValueOnce({
      id: snapshotId,
      brandId: job.brandId,
      input,
      inputHash: 'invalid',
      dependsOn: [{ record_type: 'secret-record', record_id: 'secret-id', revision: 1 }],
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await processor.run(job);
    expect(ai.submit).not.toHaveBeenCalled();
    expect(results.fail).toHaveBeenCalledWith(operation, {
      code: 'internal',
      refused: 'request_invalid',
    });
    expect(logger.error).toHaveBeenCalledWith(
      {
        brand_id: job.brandId,
        operation_id: job.operationId,
        request_id: requestId,
        reason: 'request_invalid',
      },
      'Operation request refused',
    );
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain('exact echo');
  });

  it('fails as internal with snapshot_missing when the snapshot is gone', async () => {
    getSnapshot.mockResolvedValueOnce(undefined);
    await processor.run(job);
    expect(ai.submit).not.toHaveBeenCalled();
    expect(results.fail).toHaveBeenCalledWith(operation, {
      code: 'internal',
      refused: 'snapshot_missing',
    });
  });

  it('sanitizes unexpected database errors and leaves the running operation for the reaper', async () => {
    operations.saveRunningStep.mockRejectedValueOnce(new Error('private SQL and input'));
    await expect(processor.run(job)).rejects.toThrow('Operation job failed');
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain('private SQL');
    expect(results.fail).not.toHaveBeenCalled();
    expect(operations.releaseLease).not.toHaveBeenCalled();
  });

  it('checks cancellation before a transport retry', async () => {
    ai.submit.mockImplementationOnce(() => {
      operations.getById.mockResolvedValue({ ...operation, state: 'cancelled' });
      return Promise.reject(new AiTransportError('transport_error'));
    });
    await processor.run(job);
    expect(ai.submit).toHaveBeenCalledTimes(1);
    expect(results.fail).not.toHaveBeenCalled();
    expect(results.accept).not.toHaveBeenCalled();
  });

  it('checks the attempt fence on every progress write', async () => {
    operation.attempts = 3;
    ai.status.mockResolvedValue({ ...identity, state: 'succeeded' });
    await processor.run(job);
    expect(operations.saveRunningStep).toHaveBeenNthCalledWith(
      1,
      job.brandId,
      job.operationId,
      { step: 'submitted', aiOperationId },
      3,
    );
    expect(operations.saveRunningStep).toHaveBeenNthCalledWith(
      2,
      job.brandId,
      job.operationId,
      { step: 'checking' },
      3,
    );
    expect(operations.saveRunningStep).toHaveBeenNthCalledWith(
      3,
      job.brandId,
      job.operationId,
      { step: 'accepting' },
      3,
    );
  });

  it('aborts an in-flight AI call at the deadline', async () => {
    operation.deadlineAt = new Date(Date.now() + 100);
    ai.submit.mockImplementationOnce(
      (_request, signal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener(
            'abort',
            () => {
              reject(new AiTransportError('transport_error'));
            },
            { once: true },
          );
        }),
    );
    await processor.run(job);
    expect(results.fail).toHaveBeenCalledWith(operation, { code: 'timeout' });
    expect(recovery.requeue).not.toHaveBeenCalled();
  });

  it.each(['submit', 'status', 'result'] as const)(
    'requeues a retryable %s error with attempt backoff',
    async (method) => {
      ai.status.mockResolvedValue({ ...identity, state: 'succeeded' });
      ai[method].mockRejectedValueOnce(new AiServiceError('unavailable', true, 503));
      await processor.run(job);
      expect(recovery.requeue).toHaveBeenCalledWith(operation, {
        expectedAttempts: 1,
        delayMs: 2000,
      });
      expect(results.fail).not.toHaveBeenCalled();
      expect(results.accept).not.toHaveBeenCalled();
    },
  );

  describe('reported usage (D-49)', () => {
    it('saves usage from a succeeded status before fetching the result', async () => {
      ai.status.mockResolvedValue({ ...identity, state: 'succeeded', usage });
      ai.result.mockImplementation(() => {
        expect(usageRepository.record).toHaveBeenCalledTimes(1);
        return Promise.resolve(result);
      });
      await processor.run(job);
      expect(usageRepository.record).toHaveBeenCalledWith(
        job.brandId,
        job.operationId,
        4200,
        usage.entries,
      );
      expect(results.accept).toHaveBeenCalledTimes(1);
    });

    it('keeps the usage of a result the API rejects', async () => {
      ai.status.mockResolvedValue({ ...identity, state: 'succeeded', usage });
      ai.result.mockResolvedValue(validateResultEnvelope({ not: 'a result' }));
      await processor.run(job);
      expect(usageRepository.record).toHaveBeenCalledTimes(1);
      expect(results.fail).toHaveBeenCalledWith(
        operation,
        expect.objectContaining({ code: 'invalid_output' }),
      );
    });

    it('saves usage from a failed status', async () => {
      ai.status.mockResolvedValue({
        ...identity,
        state: 'failed',
        error: { code: 'unavailable', message: 'Down', retryable: false },
        usage,
      });
      await processor.run(job);
      expect(usageRepository.record).toHaveBeenCalledTimes(1);
      expect(results.fail).toHaveBeenCalledTimes(1);
    });

    it('saves usage from the reply to a cancel at the deadline', async () => {
      operation.deadlineAt = new Date(Date.now() + 100);
      ai.status.mockResolvedValue({ ...identity, state: 'running' });
      ai.cancel.mockReset().mockResolvedValue({ ...identity, state: 'cancelled', usage });
      await processor.run(job);
      expect(results.fail).toHaveBeenCalledWith(operation, { code: 'timeout' });
      expect(usageRepository.record).toHaveBeenCalledWith(
        job.brandId,
        job.operationId,
        4200,
        usage.entries,
      );
    });

    it('ignores usage on a status that has not finished', async () => {
      ai.status
        .mockResolvedValueOnce({ ...identity, state: 'running', usage })
        .mockResolvedValue({ ...identity, state: 'succeeded' });
      await processor.run(job);
      expect(usageRepository.record).not.toHaveBeenCalled();
      expect(results.accept).toHaveBeenCalledTimes(1);
    });

    it('stores nothing from usage that breaks the contract rules, and goes on', async () => {
      ai.status.mockResolvedValue({
        ...identity,
        state: 'succeeded',
        usage: { duration_ms: 1, entries: [{ ...usageEntry, unpriced_requests: 4 }] },
      });
      await processor.run(job);
      expect(usageRepository.record).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({
          operation_id: job.operationId,
          reason: 'unpriced_above_requests',
        }),
        'AI usage rejected',
      );
      expect(results.accept).toHaveBeenCalledTimes(1);
    });

    it('never lets a failed usage save change the outcome', async () => {
      usageRepository.record.mockRejectedValue(new Error('database down'));
      ai.status.mockResolvedValue({ ...identity, state: 'succeeded', usage });
      await processor.run(job);
      expect(results.accept).toHaveBeenCalledTimes(1);
      expect(logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ operation_id: job.operationId }),
        'Saving AI usage failed',
      );
    });
  });

  it('treats a reported failed status as final even when retryable is true', async () => {
    ai.status.mockResolvedValue({
      ...identity,
      state: 'failed',
      error: { code: 'failed', message: 'Hidden', retryable: true },
    });
    await processor.run(job);
    expect(results.fail).toHaveBeenCalledWith(operation, {
      code: 'ai_failed',
      details: { code: 'failed', retryable: true },
    });
    expect(recovery.requeue).not.toHaveBeenCalled();
  });

  it.each(['submitted', 'checking', 'accepting'] as const)(
    'resumes the saved %s step without submitting again',
    async (step) => {
      operation.step = step;
      operation.aiOperationId = aiOperationId;
      ai.status.mockResolvedValue({ ...identity, state: 'succeeded' });
      await processor.run(job);
      expect(ai.submit).not.toHaveBeenCalled();
      expect(ai.status).toHaveBeenCalled();
      expect(results.accept).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['transition', 'saveRunningStep'] as const)(
    'quietly stops after a fenced %s loses the operation',
    async (method) => {
      operations[method].mockRejectedValueOnce(new InvalidStateTransitionError());
      await expect(processor.run(job)).resolves.toBeUndefined();
      expect(results.fail).not.toHaveBeenCalled();
      expect(results.accept).not.toHaveBeenCalled();
      expect(recovery.requeue).not.toHaveBeenCalled();
    },
  );

  it('aborts a polling run on lost lease without further writes', async () => {
    operations.renewLease.mockResolvedValue(false);
    ai.status.mockResolvedValue({ ...identity, state: 'running' });
    await expect(processor.run(job)).resolves.toBeUndefined();
    expect(operations.renewLease).toHaveBeenCalledWith(
      job.brandId,
      job.operationId,
      1,
      expect.any(Date),
    );
    expect(results.fail).not.toHaveBeenCalled();
    expect(results.accept).not.toHaveBeenCalled();
    expect(operations.releaseLease).not.toHaveBeenCalled();
  });

  it('fails and cancels after the deadline while polling', async () => {
    operation.deadlineAt = new Date(Date.now() + 100);
    ai.status.mockResolvedValue({ ...identity, state: 'running' });
    await processor.run(job);
    expect(results.fail).toHaveBeenCalledWith(operation, { code: 'timeout' });
    expect(ai.cancel).toHaveBeenCalledWith(aiOperationId, expect.any(AbortSignal));
  });

  it('fails an overdue queued operation without starting another attempt and cancels its saved AI operation', async () => {
    operations.getById
      .mockReset()
      .mockResolvedValue({ ...operation, state: 'queued', deadlineAt: new Date(0), aiOperationId });
    await processor.run(job);
    expect(operations.transition).not.toHaveBeenCalled();
    expect(recovery.timeout).toHaveBeenCalled();
    expect(ai.cancel).toHaveBeenCalled();
  });

  it.each(['user cancel', 'fenced cancellation', 'deadline'] as const)(
    'makes only one best-effort AI cancel after %s, even on a transport error',
    async (path) => {
      operation.deadlineAt = new Date(Date.now() + 1500);
      ai.cancel
        .mockReset()
        .mockResolvedValue(undefined)
        .mockRejectedValueOnce(new AiTransportError('transport_error'));
      if (path === 'deadline') {
        operation.deadlineAt = new Date(Date.now() + 100);
        ai.status.mockResolvedValue({ ...identity, state: 'running' });
      } else if (path === 'user cancel') {
        ai.status.mockImplementationOnce(() => {
          operations.getById.mockResolvedValue({ ...operation, state: 'cancelled' });
          return Promise.resolve({ ...identity, state: 'running' });
        });
      } else {
        ai.submit.mockImplementationOnce(() => {
          operations.getById.mockResolvedValue({ ...operation, state: 'cancelled' });
          return Promise.resolve({ ...identity, created: true, state: 'queued' });
        });
        operations.saveRunningStep.mockRejectedValueOnce(new InvalidStateTransitionError());
      }
      await processor.run(job);
      expect(ai.cancel).toHaveBeenCalledTimes(1);
      expect(ai.cancel).toHaveBeenCalledWith(aiOperationId, processor.shutdownSignal);
      expect(results.accept).not.toHaveBeenCalled();
    },
  );

  it('aborts a best-effort AI cancel on shutdown', async () => {
    const entered = deferred<undefined>();
    operation.aiOperationId = aiOperationId;
    operations.getById
      .mockReset()
      .mockResolvedValueOnce({ ...operation, state: 'queued' })
      .mockResolvedValue({ ...operation, state: 'cancelled' });
    ai.cancel.mockImplementationOnce(
      (_id: string, signal?: AbortSignal) =>
        new Promise((_resolve, reject) => {
          entered.resolve(undefined);
          signal?.addEventListener(
            'abort',
            () => {
              reject(new AiTransportError('transport_error'));
            },
            { once: true },
          );
        }),
    );
    const running = processor.run(job);
    await entered.promise;
    processor.stop();
    await running;
    expect(ai.cancel).toHaveBeenCalledTimes(1);
  });

  it('survives brief renewal errors, logs once, and renews again before the lease expires', async () => {
    operations.renewLease
      .mockRejectedValueOnce(new Error('private DB error'))
      .mockRejectedValueOnce(new Error('private DB error'))
      .mockImplementation(() => {
        ai.status.mockResolvedValue({ ...identity, state: 'succeeded' });
        return Promise.resolve(true);
      });
    ai.status.mockResolvedValue({ ...identity, state: 'running' });
    await expect(processor.run(job)).resolves.toBeUndefined();
    expect(operations.renewLease.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(results.accept).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith(
      { brand_id: job.brandId, operation_id: job.operationId, request_id: requestId },
      'Operation lease renewal failed',
    );
  });

  it('quietly stops when renewal errors persist until the current lease expires', async () => {
    operations.renewLease.mockRejectedValue(new Error('private DB error'));
    operation.leaseExpiresAt = new Date(Date.now() + 600);
    ai.status.mockResolvedValue({ ...identity, state: 'running' });
    await expect(processor.run(job)).resolves.toBeUndefined();
    // Stopping a moment before expiry is safe: the reaper only reclaims after it.
    expect(Date.now()).toBeGreaterThanOrEqual(operation.leaseExpiresAt.getTime() - TIMER_SLACK_MS);
    expect(results.fail).not.toHaveBeenCalled();
    expect(results.accept).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain('private DB error');
  });

  it('uses the last successful renewal expiry when later renewals fail', async () => {
    let renewedUntil = operation.leaseExpiresAt?.getTime() ?? 0;
    operations.renewLease
      .mockImplementationOnce((_brand: string, _id: string, _attempt: number, until: Date) => {
        renewedUntil = until.getTime();
        return Promise.resolve(true);
      })
      .mockRejectedValue(new Error('private DB error'));
    ai.status.mockResolvedValue({ ...identity, state: 'running' });
    await expect(processor.run(job)).resolves.toBeUndefined();
    // Timers can fire about a millisecond early as Date.now() measures them.
    expect(Date.now()).toBeGreaterThanOrEqual(renewedUntil - TIMER_SLACK_MS);
    expect(results.fail).not.toHaveBeenCalled();
    expect(results.accept).not.toHaveBeenCalled();
  });
});
