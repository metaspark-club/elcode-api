import { Inject, Injectable } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';
import { APP_CONFIG } from '../config/config.js';
import type { AppConfig } from '../config/config.js';
import { DATABASE } from '../db/db.js';
import type { Db, Transaction } from '../db/db.js';
import { BrandBatchesRepository } from './brand-batches.repository.js';
import type { BrandBatch } from './brand-batches.repository.js';

type OnSettled = (batch: BrandBatch, tx: Transaction) => Promise<unknown>;
const POLL_MS = 250;
const MAX_SETTLEMENT_ATTEMPTS = 5;
const MAX_RETRY_MS = 30_000;
const FIRST_RETRY_MS = 5_000;

@Injectable()
export class BrandBatchSettler {
  private timer?: NodeJS.Timeout;
  private inFlight?: Promise<void>;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly batches: BrandBatchesRepository,
    private readonly logger: PinoLogger,
  ) {}

  start(onSettled: OnSettled, afterSweep: () => Promise<void>) {
    this.timer ??= setInterval(() => {
      this.inFlight ??= this.sweep(onSettled)
        .then(() => (this.timer ? afterSweep() : undefined))
        .finally(() => {
          this.inFlight = undefined;
        });
    }, POLL_MS);
  }

  async stop() {
    clearInterval(this.timer);
    this.timer = undefined;
    await this.inFlight;
  }

  private async sweep(onSettled: OnSettled) {
    try {
      await this.db.transaction(async (tx) => {
        const batches = await this.batches.claim(this.config.INGESTION_BATCH_QUIET_MS, tx);
        for (const batch of batches) {
          try {
            await tx.transaction(async (savepoint) => {
              await onSettled(batch, savepoint);
              await this.batches.consume(batch, savepoint);
            });
          } catch {
            const attempts = batch.settlementFailures + 1;
            const context = { brand_id: batch.brandId, request_id: batch.id, attempts };
            if (attempts >= MAX_SETTLEMENT_ATTEMPTS) {
              await this.batches.consume(batch, tx);
              this.logger.error(context, 'Ingestion batch settlement abandoned after retries');
            } else {
              const retryMs = Math.min(FIRST_RETRY_MS * 2 ** (attempts - 1), MAX_RETRY_MS);
              await this.batches.retry(batch, retryMs, tx);
              this.logger.warn(
                { ...context, retry_ms: retryMs },
                'Ingestion batch settlement will retry',
              );
            }
          }
        }
      });
    } catch {
      this.logger.error('Ingestion batch sweep failed');
    }
  }
}
