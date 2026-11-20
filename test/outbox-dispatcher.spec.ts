import { Test } from '@nestjs/testing';
import { PinoLogger } from 'nestjs-pino';
import { AiOperationsRepository } from '../src/ai-integration/ai-operations.repository.js';
import { OutboxRepository } from '../src/ai-integration/outbox.repository.js';
import {
  OPERATION_QUEUE,
  OutboxDispatcher,
} from '../src/ai-integration/worker/outbox-dispatcher.js';
import { DATABASE } from '../src/db/db.js';

const { jest } = import.meta;
const add = jest.fn();
const transition = jest.fn();
const get = jest.fn();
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
            Promise.resolve([{ id: 'event', brandId: 'brand', operationId: 'operation' }]),
          transition,
        },
      },
      { provide: AiOperationsRepository, useValue: { getById: get } },
      { provide: OPERATION_QUEUE, useValue: { add } },
      { provide: PinoLogger, useValue: { info: jest.fn(), error: jest.fn() } },
    ],
  }).compile();
  dispatcher = module.get(OutboxDispatcher);
});
afterEach(() => jest.restoreAllMocks());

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
