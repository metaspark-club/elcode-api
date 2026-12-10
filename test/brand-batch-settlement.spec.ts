import type { Transaction } from '../src/db/db.js';
import { BrandBatchSettlement } from '../src/knowledge/brand-batch-settlement.js';
import type { ConflictsService } from '../src/knowledge/conflicts.service.js';
import type { FollowUpBatchesRepository } from '../src/knowledge/follow-up-batches.repository.js';

const { jest } = import.meta;

it('queues conflict detection, then opens the follow-up batch, in the settlement transaction', async () => {
  const calls: unknown[][] = [];
  const queueDetection = jest.fn((...args: unknown[]) => {
    calls.push(['queueDetection', ...args]);
    return Promise.resolve();
  });
  const schedule = jest.fn((...args: unknown[]) => {
    calls.push(['schedule', ...args]);
    return Promise.resolve();
  });
  const settlement = new BrandBatchSettlement(
    { queueDetection } as unknown as ConflictsService,
    { schedule } as unknown as FollowUpBatchesRepository,
  );
  const tx = {} as unknown as Transaction;
  const activityAt = new Date('2026-12-09T10:00:00Z');
  await settlement.settled(
    { id: 'batch', brandId: 'brand', activityAt, settlementFailures: 0 },
    tx,
  );
  expect(calls).toEqual([
    ['queueDetection', 'brand', 'batch', tx],
    ['schedule', 'brand', tx, activityAt],
  ]);
});
