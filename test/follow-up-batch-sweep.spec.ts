import { PinoLogger } from 'nestjs-pino';
import type { AppConfig } from '../src/config/config.js';
import { FollowUpBatchSweep } from '../src/knowledge/follow-up-batch-sweep.js';
import type { FollowUpBatchesRepository } from '../src/knowledge/follow-up-batches.repository.js';
import type { FollowUpGenerationService } from '../src/knowledge/follow-up-generation.service.js';

const { jest } = import.meta;

it('sweeps quiet follow-up batches on its own interval, with no ingestion batch settling', async () => {
  const pending = jest.fn(() => Promise.resolve([{ brandId: 'brand' }]));
  const afterQuietPeriod = jest.fn(() => Promise.resolve());
  const sweep = new FollowUpBatchSweep(
    { INGESTION_BATCH_QUIET_MS: 1_000 } as AppConfig,
    { pending } as unknown as FollowUpBatchesRepository,
    { afterQuietPeriod } as unknown as FollowUpGenerationService,
    { error: jest.fn() } as unknown as PinoLogger,
  );
  jest.useFakeTimers({ now: 10_000 });
  try {
    sweep.start();
    sweep.start();
    await jest.advanceTimersByTimeAsync(250);
    expect(afterQuietPeriod).toHaveBeenCalledTimes(1);
    expect(afterQuietPeriod).toHaveBeenCalledWith('brand', new Date(9_250));
    await jest.advanceTimersByTimeAsync(500);
    expect(afterQuietPeriod).toHaveBeenCalledTimes(3);
    await sweep.stop();
    await jest.advanceTimersByTimeAsync(1_000);
    expect(afterQuietPeriod).toHaveBeenCalledTimes(3);
  } finally {
    await sweep.stop();
    jest.useRealTimers();
  }
});
