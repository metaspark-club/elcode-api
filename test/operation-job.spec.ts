import { setImmediate as nextTurn, setTimeout as sleep } from 'node:timers/promises';
import type { OperationStatus } from '@elcode-org/contracts';
import { Test } from '@nestjs/testing';
import { PinoLogger } from 'nestjs-pino';
import { AiOperationsRepository } from '../src/ai-integration/ai-operations.repository.js';
import type { AiOperation } from '../src/ai-integration/ai-operations.repository.js';
import { InputSnapshotsRepository } from '../src/ai-integration/input-snapshots.repository.js';
import { AiServiceClient } from '../src/ai-integration/worker/ai-service.client.js';
import { validateResultEnvelope } from '../src/ai-integration/worker/operation-contract.js';
import { OperationJobProcessor } from '../src/ai-integration/worker/operation-job.processor.js';
import { OperationQueue } from '../src/ai-integration/worker/operation-queue.js';
import { OperationResultsService } from '../src/ai-integration/worker/operation-results.service.js';
import { parseConfig } from '../src/config/config.js';
import { EL_OS_BRAND_ID } from '../src/db/seed-data.js';
import { validEnv } from './fixtures.js';

const { jest } = import.meta;
const job = { brandId: EL_OS_BRAND_ID, operationId: '019a8f00-0000-7000-8000-000000000002' };
const requestId = '019a8f00-0000-7000-8000-000000000003';
const snapshotId = '019a8f00-0000-7000-8000-000000000004';
const aiOperationId = 'ai-echo';
const input = { message: 'exact echo' };
const inputHash = 'a'.repeat(64);
const identity = { schema_version: 1 as const, operation_id: aiOperationId, request_id: requestId };
const result = validateResultEnvelope({
  ...identity,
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
};
const getSnapshot = jest.fn<
  ReturnType<InputSnapshotsRepository['getById']>,
  Parameters<InputSnapshotsRepository['getById']>
>();
const ai = {
  submit: jest.fn(),
  status: jest.fn<Promise<OperationStatus>, []>(),
  result: jest.fn(),
  cancel: jest.fn(),
};
const results = { fail: jest.fn(), accept: jest.fn() };
const logger = { info: jest.fn(), error: jest.fn() };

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
      deadlineAt: new Date(now.getTime() + 600_000),
      failureCode: null,
      failureReason: null,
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
        { provide: PinoLogger, useValue: logger },
      ],
    }).compile();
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
    expect(operations.saveRunningStep).toHaveBeenLastCalledWith(job.brandId, job.operationId, {
      step: 'checking',
    });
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
});
