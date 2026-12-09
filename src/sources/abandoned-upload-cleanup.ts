import { Inject, Injectable } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';
import { APP_CONFIG } from '../config/config.js';
import type { AppConfig } from '../config/config.js';
import { SourceStorageProvider } from './source-storage.provider.js';
import { LINK_EXPIRY_SECONDS } from './sources.rules.js';
import { SourcesRepository } from './sources.repository.js';

const graceSeconds = 300;
const batchSize = 20;

@Injectable()
export class AbandonedUploadCleanup {
  private timer?: NodeJS.Timeout;
  private inFlight?: Promise<void>;

  constructor(
    private readonly sources: SourcesRepository,
    @Inject(SourceStorageProvider) private readonly storage: Pick<SourceStorageProvider, 'remove'>,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(PinoLogger) private readonly logger: Pick<PinoLogger, 'error'>,
  ) {}

  start() {
    this.timer ??= setInterval(() => {
      void this.sweep();
    }, this.config.UPLOAD_CLEANUP_INTERVAL_MS);
  }

  async stop() {
    clearInterval(this.timer);
    this.timer = undefined;
    await this.inFlight;
  }

  sweep() {
    this.inFlight ??= this.runSweep().finally(() => {
      this.inFlight = undefined;
    });
    return this.inFlight;
  }

  private async runSweep() {
    const now = Date.now();
    try {
      const uploads = await this.sources.claimAbandonedUploads(
        new Date(now - (LINK_EXPIRY_SECONDS + graceSeconds) * 1000),
        new Date(now - this.config.UPLOAD_CLEANUP_INTERVAL_MS),
        batchSize,
      );
      // The state is committed before deletion. If deletion or its acknowledgement fails,
      // the staging key remains on the abandoned row, so both deletions run again. An abandoned
      // revision never becomes current, so its published key (`s3_key`) is never read: a
      // completion that published its bytes and then failed would otherwise leave them in S3.
      await Promise.all(
        uploads.map(async ({ id, brandId, uploadKey, s3Key }) => {
          if (uploadKey === null) return;
          try {
            await this.storage.remove(uploadKey);
            if (s3Key !== null) await this.storage.remove(s3Key);
            await this.sources.clearAbandonedUploadKey(brandId, id, uploadKey);
          } catch {
            this.logger.error(
              { brand_id: brandId, source_revision_id: id },
              'Abandoned upload deletion failed',
            );
          }
        }),
      );
    } catch {
      this.logger.error('Abandoned upload cleanup failed');
    }
  }
}
