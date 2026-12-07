import { setTimeout as sleep } from 'node:timers/promises';
import { Inject, Injectable } from '@nestjs/common';
import { Queue, Worker } from 'bullmq';
import { PinoLogger } from 'nestjs-pino';
import { APP_CONFIG } from '../../config/config.js';
import type { AppConfig } from '../../config/config.js';
import { DesignRendersRepository } from '../../designs/design-renders.repository.js';
import type { DesignRenderJob } from '../../designs/design-renders.repository.js';
import { DesignRenderProcessor } from './design-render.processor.js';

const queueName = 'design-renders';

@Injectable()
export class DesignRenderQueue {
  private queue?: Queue<DesignRenderJob, void, 'render'>;
  private worker?: Worker<DesignRenderJob, void, 'render'>;
  private timer?: NodeJS.Timeout;
  private inFlight?: Promise<void>;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly renders: DesignRendersRepository,
    private readonly processor: DesignRenderProcessor,
    @Inject(PinoLogger) private readonly logger: Pick<PinoLogger, 'error'>,
  ) {}

  start() {
    if (this.queue) return;
    const prefix = this.config.QUEUE_PREFIX;
    const url = this.config.REDIS_URL;
    const queue = new Queue<DesignRenderJob, void, 'render'>(queueName, {
      prefix,
      connection: { url, maxRetriesPerRequest: 1, enableOfflineQueue: false },
    });
    this.queue = queue;
    queue.on('error', () => {
      this.logger.error('Design render queue connection error');
    });
    const worker = new Worker<DesignRenderJob, void, 'render'>(
      queueName,
      ({ data }) => this.processor.run(data),
      {
        prefix,
        connection: { url, maxRetriesPerRequest: null },
        concurrency: 1,
        autorun: false,
        maxStalledCount: 0,
      },
    );
    this.worker = worker;
    worker.on('error', () => {
      this.logger.error('Design render worker connection error');
    });
    worker.on('failed', () => {
      this.logger.error('Design render job could not update its state');
    });
    this.timer = setInterval(() => {
      this.inFlight ??= this.dispatch(queue).finally(() => {
        this.inFlight = undefined;
      });
    }, 500);
    // Closing a consumer that never connected should not wait for a blocking Redis command.
    void worker
      .waitUntilReady()
      .then(() => (this.timer ? worker.run() : undefined))
      .catch(() => {
        if (this.timer) this.logger.error('Design render worker stopped with an error');
      });
  }

  async close() {
    clearInterval(this.timer);
    this.timer = undefined;
    try {
      await this.inFlight;
      await this.worker?.close();
    } finally {
      await this.queue?.close();
    }
  }

  private async dispatch(queue: Queue<DesignRenderJob, void, 'render'>) {
    const timer = new AbortController();
    try {
      const jobs = await this.renders.reserveDispatch();
      if (jobs.length === 0) return;
      const enqueue = queue.addBulk(
        jobs.map((job) => ({
          name: 'render',
          data: job,
          opts: {
            jobId: `${job.versionId}-${job.generation}-${String(job.attempts)}`,
            // PostgreSQL owns the attempt budget, including interrupted attempts.
            removeOnComplete: true,
            removeOnFail: true,
          },
        })),
      );
      await Promise.race([
        enqueue,
        sleep(5_000, undefined, { signal: timer.signal, ref: false }).then(() => {
          throw new Error('Design render enqueue timed out');
        }),
      ]);
    } catch {
      this.logger.error('Design render dispatch failed');
    } finally {
      timer.abort();
    }
  }
}
