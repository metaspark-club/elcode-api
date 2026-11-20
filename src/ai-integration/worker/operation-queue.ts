import { addAbortListener } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { Inject, Injectable } from '@nestjs/common';
import { Queue, Worker } from 'bullmq';
import type { JobsOptions } from 'bullmq';
import { PinoLogger } from 'nestjs-pino';
import { APP_CONFIG } from '../../config/config.js';
import type { AppConfig } from '../../config/config.js';
import { OperationJobProcessor } from './operation-job.processor.js';
import type { OperationJob } from './operation-job.processor.js';
import type { DispatchQueue } from './outbox-dispatcher.js';
import type { RecoveryQueue } from './operation-reaper.js';

const AI_OPERATIONS_QUEUE_NAME = 'ai-operations';
const WORKER_CONCURRENCY = 4;
const REDIS_STARTUP_LOG_DELAY_MS = 10_000;
const ENQUEUE_TIMEOUT_MS = 10_000;

@Injectable()
export class OperationQueue implements DispatchQueue, RecoveryQueue {
  private queue?: Queue<OperationJob, void, 'run'>;
  private worker?: Worker<OperationJob, void, 'run'>;
  private ready = false;
  private startupErrorReported = false;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly processor: OperationJobProcessor,
    private readonly logger: PinoLogger,
  ) {}

  async start(): Promise<boolean> {
    const shutdown = this.processor.shutdownSignal;
    if (shutdown.aborted) return false;
    // BullMQ creates and owns the Redis connections when given connection options.
    const queue = new Queue<OperationJob, void, 'run'>(AI_OPERATIONS_QUEUE_NAME, {
      prefix: this.config.QUEUE_PREFIX,
      connection: {
        url: this.config.REDIS_URL,
        enableOfflineQueue: false,
        maxRetriesPerRequest: 1,
      },
    });
    this.queue = queue;
    queue.on('error', () => {
      this.reportConnectionError('Operation queue connection error');
    });
    const worker = new Worker<OperationJob, void, 'run'>(
      AI_OPERATIONS_QUEUE_NAME,
      ({ data }) => this.processor.run(data),
      {
        prefix: this.config.QUEUE_PREFIX,
        connection: { url: this.config.REDIS_URL, maxRetriesPerRequest: null },
        concurrency: WORKER_CONCURRENCY,
        autorun: false,
        maxStalledCount: 0,
      },
    );
    this.worker = worker;
    worker.on('error', () => {
      this.reportConnectionError('Operation worker connection error');
    });
    // Starting the consumer loop before Redis connects can make close() wait for a
    // blocking connection that has never become ready.
    let listener: ReturnType<typeof addAbortListener> | undefined;
    const stopped = new Promise<false>((resolve) => {
      listener = addAbortListener(shutdown, () => {
        resolve(false);
      });
    });
    const warning = setTimeout(() => {
      this.reportStartupError();
    }, REDIS_STARTUP_LOG_DELAY_MS).unref();
    try {
      const initialized = Promise.all([queue.waitUntilReady(), worker.waitUntilReady()]).then(
        () => true,
      );
      if (!(await Promise.race([initialized, stopped]))) return false;
      shutdown.throwIfAborted();
    } catch {
      this.reportStartupError();
      return false;
    } finally {
      clearTimeout(warning);
      listener?.[Symbol.dispose]();
    }

    this.ready = true;
    void worker.run().catch(() => {
      if (!shutdown.aborted) this.logger.error('Operation worker stopped with an error');
    });
    return true;
  }

  async add(name: 'run', job: OperationJob, options: JobsOptions) {
    if (!this.ready || !this.queue) throw new Error('Operation queue is not ready');
    const timer = new AbortController();
    try {
      // A connection-wide command timeout leaves Redis handshake timers alive after a
      // failed startup. Bound only the enqueue that holds an outbox row lock.
      return await Promise.race([
        this.queue.add(name, job, options),
        sleep(ENQUEUE_TIMEOUT_MS, undefined, { signal: timer.signal, ref: false }).then(() => {
          throw new Error('Operation queue enqueue timed out');
        }),
      ]);
    } finally {
      timer.abort();
    }
  }

  stopProcessing() {
    this.processor.stop();
  }

  async jobState(jobId: string) {
    if (!this.ready || !this.queue) throw new Error('Operation queue is not ready');
    const job = await this.queue.getJob(jobId);
    const state = await job?.getState();
    return state === 'unknown' ? undefined : state;
  }

  async removeJob(jobId: string) {
    if (!this.ready || !this.queue) throw new Error('Operation queue is not ready');
    const job = await this.queue.getJob(jobId);
    await job?.remove();
  }

  async close() {
    this.stopProcessing();
    this.ready = false;
    try {
      await this.worker?.close();
    } finally {
      await this.queue?.close();
    }
  }

  private reportConnectionError(message: string) {
    if (this.processor.shutdownSignal.aborted) return;
    if (this.ready) this.logger.error(message);
    else this.reportStartupError();
  }

  private reportStartupError() {
    if (this.startupErrorReported || this.processor.shutdownSignal.aborted) return;
    this.startupErrorReported = true;
    this.logger.error('Operation queue could not connect to Redis');
  }
}
