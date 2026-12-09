import { Test } from '@nestjs/testing';
import { PinoLogger } from 'nestjs-pino';
import { APP_CONFIG } from '../src/config/config.js';
import { DATABASE } from '../src/db/db.js';
import { BRAND_BATCH_SETTLED, BrandBatchSettler } from '../src/ingestion/brand-batch-settler.js';
import { BrandBatchesRepository } from '../src/ingestion/brand-batches.repository.js';

const { jest } = import.meta;

it('rolls back failed callbacks, backs off, and abandons the fifth failure', async () => {
  const batch = { id: 'batch', brandId: 'brand', activityAt: new Date(0), settlementFailures: 0 };
  const delays: number[] = [];
  let nextAttemptAt = 0;
  let consumed = false;
  const repository = {
    claim: () => Promise.resolve(consumed || Date.now() < nextAttemptAt ? [] : [{ ...batch }]),
    retry: jest.fn((_batch: unknown, delayMs: number) => {
      delays.push(delayMs);
      batch.settlementFailures++;
      nextAttemptAt = Date.now() + delayMs;
    }),
    consume: jest.fn(() => {
      consumed = true;
    }),
  };
  const logger = { error: jest.fn(), warn: jest.fn() };
  const callback = jest.fn(() => Promise.reject(new Error('Settlement failed')));
  const savepoint = {};
  const tx = { transaction: (work: (tx: object) => Promise<unknown>) => work(savepoint) };
  const module = await Test.createTestingModule({
    providers: [
      BrandBatchSettler,
      {
        provide: DATABASE,
        useValue: { transaction: (work: (tx: object) => Promise<unknown>) => work(tx) },
      },
      { provide: APP_CONFIG, useValue: { INGESTION_BATCH_QUIET_MS: 250 } },
      { provide: BrandBatchesRepository, useValue: repository },
      { provide: PinoLogger, useValue: logger },
      { provide: BRAND_BATCH_SETTLED, useValue: { settled: callback } },
    ],
  }).compile();
  const settler = module.get(BrandBatchSettler);
  jest.useFakeTimers({ now: 0 });
  try {
    settler.start();
    await jest.advanceTimersByTimeAsync(250);
    expect(callback).toHaveBeenCalledTimes(1);
    expect(callback).toHaveBeenCalledWith({ ...batch, settlementFailures: 0 }, savepoint);
    await jest.advanceTimersByTimeAsync(4_750);
    expect(callback).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(100_000);
    expect(delays).toEqual([5_000, 10_000, 20_000, 30_000]);
    expect(callback).toHaveBeenCalledTimes(5);
    expect(repository.consume).toHaveBeenCalledTimes(1);
    expect(repository.consume).toHaveBeenCalledWith(batch, tx);
    expect(logger.error).toHaveBeenCalledWith(
      { brand_id: 'brand', batch_id: 'batch', attempts: 5 },
      'Ingestion batch settlement abandoned after retries',
    );
  } finally {
    await settler.stop();
    jest.useRealTimers();
    await module.close();
  }
});
