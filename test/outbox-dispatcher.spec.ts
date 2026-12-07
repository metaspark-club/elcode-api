import { Test } from '@nestjs/testing';
import { PinoLogger } from 'nestjs-pino';
import { AiOperationsRepository } from '../src/ai-integration/ai-operations.repository.js';
import { OutboxRepository } from '../src/ai-integration/outbox.repository.js';
import {
  OPERATION_QUEUE,
  OutboxDispatcher,
  outboxRetryDelayMs,
} from '../src/ai-integration/worker/outbox-dispatcher.js';
import { DATABASE } from '../src/db/db.js';

const { jest } = import.meta;
const add = jest.fn();
const transition = jest.fn();
const get = jest.fn();
const recordFailedAttempt = jest.fn();
const logError = jest.fn();
const savepoint = {};
const tx = { transaction: async (work: (tx: object) => Promise<unknown>) => work(savepoint) };
let dispatcher: OutboxDispatcher;
beforeEach(async () => {
  get.mockResolvedValue({
    state: 'queued',
    attempts: 2,
    requestId: 'request',
    nextAttemptAt: new Date(12_000),
  });
  const module = await Test.createTestingModule({
    providers: [
      OutboxDispatcher,
      {
        provide: DATABASE,
        useValue: { transaction: async (work: (tx: object) => Promise<unknown>) => work(tx) },
      },
      {
        provide: OutboxRepository,
        useValue: {
          claimPending: () =>
            Promise.resolve([
              { id: 'event', brandId: 'brand', operationId: 'operation', attempts: 2 },
            ]),
          transition,
          recordFailedAttempt,
        },
      },
      { provide: AiOperationsRepository, useValue: { getById: get } },
      { provide: OPERATION_QUEUE, useValue: { add } },
      { provide: PinoLogger, useValue: { info: jest.fn(), error: logError } },
    ],
  }).compile();
  dispatcher = module.get(OutboxDispatcher);
});
afterEach(() => {
  jest.restoreAllMocks();
  jest.clearAllMocks();
});

it('dispatches the next attempt ID and its remaining delay using IDs-only data', async () => {
  jest.spyOn(Date, 'now').mockReturnValue(10_000);
  await dispatcher.dispatchBatch();
  expect(add).toHaveBeenCalledWith(
    'run',
    { brandId: 'brand', operationId: 'operation' },
    expect.objectContaining({ jobId: 'operation-3', delay: 2000, attempts: 1 }),
  );
  expect(transition).toHaveBeenCalledWith('brand', 'event', 'pending', 'dispatched', savepoint);
});
it.each([null, new Date(0)])('uses no delay when nextAttemptAt is %s', async (nextAttemptAt) => {
  get.mockResolvedValue({ state: 'queued', attempts: 0, nextAttemptAt });
  await dispatcher.dispatchBatch();
  expect(add).toHaveBeenCalledWith(
    'run',
    expect.any(Object),
    expect.objectContaining({ jobId: 'operation-1', delay: 0 }),
  );
});
it('marks cancelled work dispatched without creating a queue job', async () => {
  get.mockResolvedValue({ state: 'cancelled' });
  await dispatcher.dispatchBatch();
  expect(add).not.toHaveBeenCalled();
  expect(transition).toHaveBeenCalled();
});

it('backs off from one second, doubling, up to one minute', () => {
  expect([1, 2, 3, 4, 5, 6, 7, 8, 20].map(outboxRetryDelayMs)).toEqual([
    1000, 2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000, 60_000,
  ]);
});
it('records a failed enqueue with its next retry time and logs the attempt', async () => {
  jest.spyOn(Date, 'now').mockReturnValue(10_000);
  add.mockRejectedValueOnce(Object.assign(new Error('Redis timeout'), { code: 'ETIMEDOUT' }));
  await dispatcher.dispatchBatch();
  expect(transition).not.toHaveBeenCalled();
  expect(recordFailedAttempt).toHaveBeenCalledWith(
    'brand',
    'event',
    3,
    new Date(14_000),
    savepoint,
  );
  expect(logError).toHaveBeenCalledWith(
    {
      brand_id: 'brand',
      operation_id: 'operation',
      request_id: 'request',
      attempt: 3,
      next_attempt_at: new Date(14_000).toISOString(),
      error_name: 'Error',
      error_code: 'ETIMEDOUT',
    },
    'Outbox dispatch failed',
  );
  expect(JSON.stringify(logError.mock.calls)).not.toContain('Redis timeout');
});
it('keeps the batch when the failed attempt cannot be recorded', async () => {
  add.mockRejectedValueOnce(new Error('Redis timeout'));
  recordFailedAttempt.mockRejectedValueOnce(new Error('connection lost'));
  await dispatcher.dispatchBatch();
  const messages = (logError.mock.calls as unknown[][]).map((call) => call.at(-1));
  expect(messages).toEqual(['Outbox dispatch failed', 'Outbox retry time not recorded']);
  expect(JSON.stringify(logError.mock.calls)).not.toContain('connection lost');
});
