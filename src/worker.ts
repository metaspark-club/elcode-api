import { NestApplicationContextOptions } from '@nestjs/common/interfaces/nest-application-context-options.interface.js';
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { Logger } from 'nestjs-pino';
import { AppModule } from './app.module.js';
import { parseConfig } from './config/config.js';

async function main(): Promise<void> {
  const config = parseConfig(process.env);
  const app = await NestFactory.createApplicationContext(
    AppModule.register(config),
    Object.assign(new NestApplicationContextOptions(), {
      bufferLogs: true,
      abortOnError: false,
    }),
  );
  const logger = app.get(Logger);
  app.useLogger(logger);
  app.flushLogs();
  // No queues yet. Keep the process alive until a signal requests graceful shutdown.
  const keepAlive = setInterval(() => undefined, 60_000);
  let stopping = false;
  const stop = async (signal: string): Promise<void> => {
    if (stopping) return;
    stopping = true;
    clearInterval(keepAlive);
    logger.log({ signal }, 'Worker stopping');
    await app.close();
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
  logger.log('Worker started');
}

void main().catch((error: unknown) => {
  process.stderr.write(
    error instanceof Error && error.message.startsWith('Invalid configuration:')
      ? `${error.message}\n`
      : 'Worker startup failed\n',
  );
  process.exitCode = 1;
});
