import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestApplicationContextOptions } from '@nestjs/common/interfaces/nest-application-context-options.interface.js';
import type { Express, NextFunction, Request, Response } from 'express';
import type { Server } from 'node:http';
import type { Logger } from 'pino';
import { requestId } from '../logging/request-id.js';
import { serviceSecretAuth } from './auth.middleware.js';
import { MOCK_CONFIG } from './config.js';
import type { MockAiConfig } from './config.js';
import { MockAiExceptionFilter } from './exception.filter.js';
import { MOCK_LOGGER, MockAiModule } from './mock-ai.module.js';

export function configureMockAiApp(app: INestApplication<Server>): void {
  const config = app.get<MockAiConfig>(MOCK_CONFIG);
  const logger = app.get<Logger>(MOCK_LOGGER);
  app.useGlobalFilters(new MockAiExceptionFilter(logger));
  const express = app.getHttpAdapter().getInstance() as Express;
  express.disable('x-powered-by');
  app.use((request: Request, response: Response, next: NextFunction) => {
    request.id = requestId(request, response);
    response.once('finish', () => {
      // Allowlist only: no headers, URL, body, parser error or arbitrary exception.
      logger.info(
        { request_id: request.id, method: request.method, status_code: response.statusCode },
        'Mock AI request completed',
      );
    });
    next();
  });
  // Install before Nest's parsers and router, including unmatched routes.
  app.use(serviceSecretAuth(config.AI_SHARED_SECRET));
}

export async function createMockAiApp(config: MockAiConfig) {
  const app = await NestFactory.create<INestApplication<Server>>(
    MockAiModule.register(config),
    Object.assign(new NestApplicationContextOptions(), { logger: false, abortOnError: false }),
  );
  configureMockAiApp(app);
  app.enableShutdownHooks();
  return app;
}
