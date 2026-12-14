import { Test } from '@nestjs/testing';
import { PinoLogger } from 'nestjs-pino';
import { AiOperationsRepository } from '../src/ai-integration/ai-operations.repository.js';
import type { AiOperation } from '../src/ai-integration/ai-operations.repository.js';
import { OutboxRepository } from '../src/ai-integration/outbox.repository.js';
import { AiServiceClient } from '../src/ai-integration/worker/ai-service.client.js';
import { OperationReaper } from '../src/ai-integration/worker/operation-reaper.js';
import { OperationRecoveryRepository } from '../src/ai-integration/worker/operation-recovery.repository.js';
import { OperationRecoveryService } from '../src/ai-integration/worker/operation-recovery.service.js';
import { OPERATION_QUEUE } from '../src/ai-integration/worker/outbox-dispatcher.js';
import { OperationUsageRecorder } from '../src/ai-integration/worker/operation-usage.recorder.js';
import { operationJobId } from '../src/ai-integration/worker/recovery-policy.js';
import { APP_CONFIG, parseConfig } from '../src/config/config.js';
import { DATABASE } from '../src/db/db.js';
import { OperationHandlerRegistry } from '../src/ai-integration/worker/operation-handler.js';
import { validEnv } from './fixtures.js';

const { jest } = import.meta;
const now = new Date();
const row: AiOperation = {
  id: 'operation',
  brandId: 'brand',
  requestId: 'request',
  snapshotId: 'snapshot',
  inputHash: 'a'.repeat(64),
  type: 'system.echo',
  state: 'running',
  attempts: 2,
  step: 'checking',
  aiOperationId: 'ai-id',
  leaseExpiresAt: new Date(0),
  nextAttemptAt: null,
  deadlineAt: new Date(Date.now() + 600_000),
  failureCode: null,
  failureReason: null,
  createdAt: now,
  updatedAt: now,
  startedAt: now,
  finishedAt: null,
  firstStartedAt: now,
  aiDurationMs: null,
  finishLoggedAt: null,
};
const claims = {
  claimRecoverable: jest.fn(),
  listLostQueueCandidates: jest.fn(),
  claimLostQueueCandidate: jest.fn(),
};
const recovery = { requeue: jest.fn(), timeout: jest.fn() };
const outbox = { insert: jest.fn() };
const queue = { jobState: jest.fn(), removeJob: jest.fn() };
const ai = { cancel: jest.fn() };
const logger = { info: jest.fn(), error: jest.fn() };
const usage = { fromStatus: jest.fn() };
let reaper: OperationReaper;
let inTransaction: boolean;
let cancellationTransactions: boolean[];
let queueTransactions: boolean[];
let scanTransactions: boolean[];
const savepoint = {};
const tx = { transaction: async (work: (tx: object) => Promise<unknown>) => work(savepoint) };
beforeEach(async () => {
  inTransaction = false;
  cancellationTransactions = [];
  queueTransactions = [];
  scanTransactions = [];
  claims.claimRecoverable.mockReset().mockResolvedValue([row]);
  claims.listLostQueueCandidates.mockReset().mockImplementation(() => {
    scanTransactions.push(inTransaction);
    return Promise.resolve([]);
  });
  claims.claimLostQueueCandidate
    .mockReset()
    .mockImplementation((brandId: string, id: string, attempts: number) =>
      Promise.resolve({ ...row, brandId, id, attempts, state: 'queued' }),
    );
  recovery.requeue.mockResolvedValue('requeued');
  recovery.timeout.mockResolvedValue(undefined);
  queue.jobState.mockReset().mockImplementation(() => {
    queueTransactions.push(inTransaction);
    return Promise.resolve(undefined);
  });
  queue.removeJob.mockReset().mockImplementation(() => {
    queueTransactions.push(inTransaction);
    return Promise.resolve();
  });
  ai.cancel.mockImplementation(() => {
    cancellationTransactions.push(inTransaction);
    return Promise.resolve();
  });
  const module = await Test.createTestingModule({
    providers: [
      OperationReaper,
      {
        provide: DATABASE,
        useValue: {
          transaction: async (work: (tx: object) => Promise<unknown>) => {
            inTransaction = true;
            try {
              return await work(tx);
            } finally {
              inTransaction = false;
            }
          },
        },
      },
      { provide: APP_CONFIG, useValue: parseConfig({ ...validEnv, REAPER_INTERVAL_MS: '100' }) },
      { provide: AiOperationsRepository, useValue: {} },
      { provide: OperationRecoveryRepository, useValue: claims },
      { provide: OperationRecoveryService, useValue: recovery },
      { provide: OutboxRepository, useValue: outbox },
      { provide: OPERATION_QUEUE, useValue: queue },
      { provide: AiServiceClient, useValue: ai },
      { provide: PinoLogger, useValue: logger },
      { provide: OperationUsageRecorder, useValue: usage },
    ],
  }).compile();
  reaper = module.get(OperationReaper);
});
afterEach(() => reaper.stop());

it('requeues an expired lease with its attempt fence and no delay', async () => {
  await reaper.sweep();
  expect(recovery.requeue).toHaveBeenCalledWith(
    row,
    { expectedAttempts: 2, delayMs: 0 },
    savepoint,
  );
  expect(logger.info).toHaveBeenCalledWith(
    expect.objectContaining({
      brand_id: row.brandId,
      operation_id: row.id,
      request_id: row.requestId,
      action: 'requeued',
    }),
    expect.any(String),
  );
});
it('reports exhausted attempts through the shared recovery rule', async () => {
  claims.claimRecoverable.mockResolvedValue([{ ...row, attempts: 5 }]);
  recovery.requeue.mockResolvedValue('retries_exhausted');
  await reaper.sweep();
  expect(logger.info).toHaveBeenCalledWith(
    expect.objectContaining({ action: 'retries_exhausted' }),
    expect.any(String),
  );
});
it.each(['running', 'queued'] as const)(
  'times out overdue %s and cancels only after commit',
  async (state) => {
    const overdue = { ...row, state, deadlineAt: new Date(0) };
    claims.claimRecoverable.mockResolvedValue([overdue]);
    await reaper.sweep();
    expect(recovery.timeout).toHaveBeenCalledWith(overdue, savepoint);
    expect(ai.cancel).toHaveBeenCalledWith('ai-id', expect.any(AbortSignal));
    expect(cancellationTransactions).toEqual([false]);
    expect(recovery.requeue).not.toHaveBeenCalled();
  },
);
it("saves the usage in the reply to a timed-out operation's cancel", async () => {
  const overdue = { ...row, deadlineAt: new Date(0) };
  claims.claimRecoverable.mockResolvedValue([overdue]);
  const reply = { state: 'cancelled', usage: { duration_ms: 1, entries: [] } };
  ai.cancel.mockResolvedValueOnce(reply);
  await reaper.sweep();
  expect(usage.fromStatus).toHaveBeenCalledWith(overdue, reply);
});
it.each([undefined, 'completed', 'failed', 'waiting', 'delayed', 'active', 'prioritized'])(
  'reconciles queue state %s',
  async (state) => {
    claims.claimRecoverable.mockResolvedValue([]);
    claims.listLostQueueCandidates.mockResolvedValue([{ ...row, state: 'queued' }]);
    queue.jobState.mockResolvedValue(state);
    await reaper.sweep();
    expect(queue.jobState).toHaveBeenCalledWith(operationJobId(row.id, row.attempts));
    if (state === undefined || state === 'completed' || state === 'failed') {
      expect(claims.claimLostQueueCandidate).toHaveBeenCalledWith(
        row.brandId,
        row.id,
        row.attempts,
        expect.any(Date),
        60_000,
        tx,
      );
      expect(outbox.insert).toHaveBeenCalledWith(row.brandId, { operationId: row.id }, tx);
      if (state) expect(queue.removeJob).toHaveBeenCalledWith(operationJobId(row.id, row.attempts));
    } else expect(outbox.insert).not.toHaveBeenCalled();
  },
);
it('isolates a bad row and continues with the next row', async () => {
  claims.claimRecoverable.mockResolvedValue([row, { ...row, id: 'second' }]);
  recovery.requeue.mockRejectedValueOnce(new Error('private SQL'));
  await reaper.sweep();
  expect(recovery.requeue).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(logger.error.mock.calls)).not.toContain('private SQL');
});
it('continues past a full batch of healthy queue jobs to later missing jobs', async () => {
  claims.listLostQueueCandidates
    .mockResolvedValueOnce(
      Array.from({ length: 20 }, (_, index) => ({
        ...row,
        id: `queued-${String(index)}`,
        state: 'queued',
      })),
    )
    .mockResolvedValueOnce([{ ...row, id: 'later', state: 'queued' }]);
  queue.jobState.mockImplementation((id: string) =>
    Promise.resolve(id === operationJobId('later', row.attempts) ? undefined : 'waiting'),
  );
  await reaper.sweep();
  expect(claims.listLostQueueCandidates).toHaveBeenCalledTimes(2);
  expect(recovery.requeue).toHaveBeenCalledTimes(1);
  expect(recovery.requeue).toHaveBeenCalledWith(
    row,
    { expectedAttempts: row.attempts, delayMs: 0 },
    savepoint,
  );
  expect(outbox.insert).toHaveBeenCalledWith(row.brandId, { operationId: 'later' }, tx);
});

it('scans without locks and calls Redis outside transactions, then rechecks the row before inserting', async () => {
  claims.listLostQueueCandidates.mockImplementation(() => {
    scanTransactions.push(inTransaction);
    return Promise.resolve([{ ...row, state: 'queued' }]);
  });
  queue.jobState.mockImplementation(() => {
    queueTransactions.push(inTransaction);
    return Promise.resolve('completed');
  });
  await reaper.sweep();
  expect(scanTransactions).toEqual([false]);
  expect(queueTransactions).toEqual([false, false]);
  expect(claims.claimLostQueueCandidate).toHaveBeenCalledWith(
    row.brandId,
    row.id,
    row.attempts,
    expect.any(Date),
    60_000,
    tx,
  );
  expect(outbox.insert).toHaveBeenCalledTimes(1);
});

it('does not redispatch a candidate that changed or was locked while Redis was being checked', async () => {
  claims.listLostQueueCandidates.mockResolvedValue([{ ...row, state: 'queued' }]);
  claims.claimLostQueueCandidate.mockResolvedValue(undefined);
  await reaper.sweep();
  expect(queue.jobState).toHaveBeenCalled();
  expect(outbox.insert).not.toHaveBeenCalled();
});

it.each(['jobState', 'removeJob'] as const)(
  'logs one sanitized Redis %s error for a sweep and still recovers expired leases',
  async (method) => {
    claims.listLostQueueCandidates.mockResolvedValue([
      { ...row, state: 'queued' },
      { ...row, id: 'other', state: 'queued' },
    ]);
    queue.jobState.mockResolvedValue('completed');
    queue[method].mockRejectedValue(new Error('private Redis error'));
    await reaper.sweep();
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain('private Redis error');
    expect(recovery.requeue).toHaveBeenCalledTimes(1);
    expect(outbox.insert).not.toHaveBeenCalled();
    expect(queue[method]).toHaveBeenCalledTimes(1);
  },
);

it('aborts an in-flight AI cancellation when stop is called', async () => {
  claims.claimRecoverable.mockResolvedValue([{ ...row, deadlineAt: new Date(0) }]);
  let entered!: () => void;
  const cancelling = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let observedSignal: AbortSignal | undefined;
  ai.cancel.mockImplementationOnce(
    (_id: string, signal?: AbortSignal) =>
      new Promise<void>((resolve) => {
        observedSignal = signal;
        entered();
        signal?.addEventListener(
          'abort',
          () => {
            resolve();
          },
          { once: true },
        );
      }),
  );
  const sweep = reaper.sweep();
  await cancelling;
  await reaper.stop();
  expect(observedSignal?.aborted).toBe(true);
  await sweep;
});
it('prevents overlapping timer sweeps and stop waits for the sweep in flight', async () => {
  let finish!: (value: AiOperation[]) => void;
  claims.claimRecoverable.mockImplementationOnce(
    () =>
      new Promise<AiOperation[]>((resolve) => {
        finish = resolve;
      }),
  );
  reaper.start();
  await new Promise((resolve) => setTimeout(resolve, 260));
  expect(claims.claimRecoverable).toHaveBeenCalledTimes(1);
  let stopped = false;
  const stop = reaper.stop().then(() => {
    stopped = true;
  });
  await Promise.resolve();
  expect(stopped).toBe(false);
  finish([]);
  await stop;
});

describe('shared recovery transaction', () => {
  it.each([1, 4, 5])(
    'requeues or fails at attempt %s through fenced transitions',
    async (attempts) => {
      const transition = jest.fn().mockResolvedValue(undefined);
      const insert = jest.fn().mockResolvedValue(undefined);
      const transaction = jest.fn(async (work: (tx: object) => Promise<unknown>) =>
        work(savepoint),
      );
      const module = await Test.createTestingModule({
        providers: [
          OperationRecoveryService,
          { provide: DATABASE, useValue: { transaction } },
          { provide: AiOperationsRepository, useValue: { transition } },
          { provide: OutboxRepository, useValue: { insert } },
          { provide: OperationHandlerRegistry, useValue: new OperationHandlerRegistry([]) },
        ],
      }).compile();
      const service = module.get(OperationRecoveryService);
      const action = await service.requeue(
        { ...row, attempts },
        { expectedAttempts: attempts, delayMs: 2000 },
      );
      expect(transaction).toHaveBeenCalledTimes(1);
      expect(action).toBe(attempts === 5 ? 'retries_exhausted' : 'requeued');
      expect(transition).toHaveBeenCalledWith(
        row.brandId,
        row.id,
        'running',
        attempts === 5 ? 'failed' : 'queued',
        expect.objectContaining({ expectedAttempts: attempts }),
        savepoint,
      );
      expect(insert).toHaveBeenCalledTimes(attempts === 5 ? 0 : 1);
    },
  );
});
