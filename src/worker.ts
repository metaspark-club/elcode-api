import { NestApplicationContextOptions } from '@nestjs/common/interfaces/nest-application-context-options.interface.js';
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { Logger } from 'nestjs-pino';
import { DesignRenderQueue } from './ai-integration/worker/design-render.queue.js';
import { OperationQueue } from './ai-integration/worker/operation-queue.js';
import { OutboxDispatcher } from './ai-integration/worker/outbox-dispatcher.js';
import { OperationReaper } from './ai-integration/worker/operation-reaper.js';
import { WorkerModule } from './ai-integration/worker/worker.module.js';
import { parseConfig } from './config/config.js';
import { AbandonedUploadCleanup } from './sources/abandoned-upload-cleanup.js';
import { BrandBatchSettler } from './ingestion/brand-batch-settler.js';
import { ConflictsService } from './knowledge/conflicts.service.js';
import { FollowUpBatchSweep } from './knowledge/follow-up-batch-sweep.js';
import { FollowUpBatchesRepository } from './knowledge/follow-up-batches.repository.js';

async function main(): Promise<void> {
  const config = parseConfig(process.env);
  const app = await NestFactory.createApplicationContext(
    WorkerModule.register(config),
    Object.assign(new NestApplicationContextOptions(), {
      bufferLogs: true,
      abortOnError: false,
    }),
  );
  const logger = app.get(Logger);
  app.useLogger(logger);
  app.flushLogs();
  const dispatcher = app.get(OutboxDispatcher);
  const reaper = app.get(OperationReaper);
  const cleanup = app.get(AbandonedUploadCleanup);
  const queue = app.get(OperationQueue);
  const renderQueue = app.get(DesignRenderQueue);
  const batchSettler = app.get(BrandBatchSettler);
  const conflicts = app.get(ConflictsService);
  const followUps = app.get(FollowUpBatchSweep);
  const followUpBatches = app.get(FollowUpBatchesRepository);
  const lifecycle = { stopping: false };
  const stop = async (signal: string): Promise<void> => {
    if (lifecycle.stopping) return;
    lifecycle.stopping = true;
    queue.stopProcessing();
    logger.log({ signal }, 'Worker stopping');
    try {
      await Promise.all([
        dispatcher.stop(),
        reaper.stop(),
        cleanup.stop(),
        batchSettler.stop(),
        renderQueue.close(),
      ]);
    } finally {
      try {
        await queue.close();
      } finally {
        await app.close();
      }
    }
    logger.log('Worker stopped');
  };
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, () => {
      void stop(signal).catch(() => {
        process.stderr.write('Worker shutdown failed\n');
        process.exitCode = 1;
      });
    });
  }
  if ((await queue.start()) && !lifecycle.stopping) {
    renderQueue.start();
    dispatcher.start();
    reaper.start();
    cleanup.start();
    batchSettler.start(
      async ({ brandId, id, activityAt }, tx) => {
        await conflicts.queueDetection(brandId, id, tx);
        await followUpBatches.schedule(brandId, tx, activityAt);
      },
      () => followUps.sweep(),
    );
    logger.log('Worker started');
  }
}

void main().catch((error: unknown) => {
  process.stderr.write(
    error instanceof Error && error.message.startsWith('Invalid configuration:')
      ? `${error.message}\n`
      : 'Worker startup failed\n',
  );
  process.exitCode = 1;
});
