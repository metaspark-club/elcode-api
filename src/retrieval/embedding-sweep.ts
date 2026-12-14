import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';
import { AiOperationsService } from '../ai-integration/ai-operations.service.js';
import { toJson } from '../ai-integration/input-hash.js';
import { deadlineFromNow } from '../ai-integration/operation-deadline.js';
import { APP_CONFIG } from '../config/config.js';
import type { AppConfig } from '../config/config.js';
import { DATABASE } from '../db/db.js';
import type { Db } from '../db/db.js';
import { embeddingItemId, embedTexts } from './embedding.rules.js';
import { EmbeddingsRepository } from './embeddings.repository.js';
import type { NewEmbedding } from './embeddings.repository.js';

const POLL_MS = 1_000;
const FIRST_RETRY_MS = 30_000;
const MAX_RETRY_MS = 30 * 60_000;

/**
 * Keeps every item posts may use, and every brief, embedded (D-48). It compares what is stored
 * with what should be, so existing records, edits, late results and failures need no hook in the
 * features that own the records.
 */
@Injectable()
export class EmbeddingSweep {
  private timer?: NodeJS.Timeout;
  private inFlight?: Promise<void>;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly embeddings: EmbeddingsRepository,
    private readonly creator: AiOperationsService,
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

  private async sweep() {
    try {
      for (const brandId of await this.embeddings.brandsWithPending()) {
        try {
          await this.embedBrand(brandId);
        } catch {
          this.logger.error({ brand_id: brandId }, 'Embedding a brand failed');
        }
      }
    } catch {
      this.logger.error('Embedding sweep failed');
    }
  }

  /** Reuses vectors for text already embedded and queues one operation for the rest. */
  embedBrand(brandId: string) {
    return this.db.transaction(async (tx) => {
      if (!(await this.embeddings.tryLockBrand(brandId, tx))) return;
      if (!this.mayStart(await this.embeddings.recentOperations(brandId, tx))) return;
      const pending = await this.embeddings.nextPending(brandId, tx);
      if (pending.length === 0) return;
      await this.embeddings.removeDeletedPassages(brandId, tx);
      const known = await this.embeddings.byHash(
        brandId,
        pending.flatMap(({ input }) => input?.hash ?? []),
        tx,
      );
      const ready: NewEmbedding[] = [];
      const items = [];
      for (const { input, ...key } of pending) {
        const saved = input && known.get(input.hash);
        if (saved) ready.push({ ...key, ...saved });
        else if (input)
          items.push({ item_id: embeddingItemId(key), type: input.type, fields: input.fields });
        // Remember that this revision has no text, so it isn't picked up again.
        else
          ready.push({
            ...key,
            inputHash: '',
            embedding: null,
            model: null,
            pipelineVersion: null,
          });
      }
      await this.embeddings.save(brandId, ready, tx);
      if (items.length === 0) return;
      await this.creator.createInTransaction(
        brandId,
        {
          type: embedTexts,
          requestId: randomUUID(),
          input: toJson({ items }),
          // Each item ID carries its revision, checked one by one when the result is saved.
          dependsOn: [],
          deadlineAt: deadlineFromNow(this.config),
        },
        tx,
      );
    });
  }

  /** One running operation per brand, and a doubling wait after consecutive failures. */
  private mayStart(recent: Awaited<ReturnType<EmbeddingsRepository['recentOperations']>>) {
    const [latest] = recent;
    if (!latest) return true;
    if (latest.state === 'queued' || latest.state === 'running') return false;
    const firstSuccess = recent.findIndex(({ state }) => state === 'succeeded');
    const failures = firstSuccess < 0 ? recent.length : firstSuccess;
    if (failures === 0) return true;
    const wait = Math.min(FIRST_RETRY_MS * 2 ** (failures - 1), MAX_RETRY_MS);
    return (latest.finishedAt?.getTime() ?? 0) + wait <= Date.now();
  }
}
