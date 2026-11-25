import { Inject, Injectable } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';
import { APP_CONFIG } from '../config/config.js';
import type { AppConfig } from '../config/config.js';
import { FollowUpBatchesRepository } from './follow-up-batches.repository.js';
import { FollowUpGenerationService } from './follow-up-generation.service.js';

@Injectable()
export class FollowUpBatchSweep {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly batches: FollowUpBatchesRepository,
    private readonly generation: FollowUpGenerationService,
    private readonly logger: PinoLogger,
  ) {}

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
