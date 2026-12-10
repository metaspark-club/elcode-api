import { Inject, Injectable } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';
import { APP_CONFIG } from '../config/config.js';
import type { AppConfig } from '../config/config.js';
import { FollowUpBatchesRepository } from './follow-up-batches.repository.js';
import { FollowUpGenerationService } from './follow-up-generation.service.js';

const POLL_MS = 250;

/** Starts follow-up generation for brands whose follow-up batch has been quiet long enough. */
@Injectable()
export class FollowUpBatchSweep {
  private timer?: NodeJS.Timeout;
  private inFlight?: Promise<void>;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly batches: FollowUpBatchesRepository,
    private readonly generation: FollowUpGenerationService,
    private readonly logger: PinoLogger,
  ) {}

  start() {
    this.timer ??= setInterval(() => {
      this.inFlight ??= this.sweep().finally(() => {
        this.inFlight = undefined;
      });
    }, POLL_MS);
  }

  async stop() {
    clearInterval(this.timer);
    this.timer = undefined;
    await this.inFlight;
  }

  async sweep() {
    try {
      const cutoff = new Date(Date.now() - this.config.INGESTION_BATCH_QUIET_MS);
      for (const { brandId } of await this.batches.pending(cutoff)) {
        try {
          await this.generation.afterQuietPeriod(brandId, cutoff);
        } catch {
          this.logger.error({ brand_id: brandId }, 'Follow-up generation batch failed');
        }
      }
    } catch {
      this.logger.error('Follow-up generation sweep failed');
    }
  }
}
