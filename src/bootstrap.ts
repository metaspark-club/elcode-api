import { NestApplicationContextOptions } from '@nestjs/common/interfaces/nest-application-context-options.interface.js';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { Request, Response, NextFunction } from 'express';
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { Logger } from 'nestjs-pino';
import type { DestinationStream } from 'pino';
import { AppModule } from './app.module.js';
import type { AppConfig } from './config/config.js';
import { MAX_DESIGN_DOCUMENT_BYTES } from './designs/design-document.rules.js';
import { requestId } from './logging/request-id.js';

export const JSON_BODY_LIMIT = '512kb';

export function configureHttpApp(
  app: NestExpressApplication,
  config: Pick<AppConfig, 'CORS_ORIGINS'>,
): void {
  app.useLogger(app.get(Logger));
  app.getHttpAdapter().getInstance().disable('x-powered-by');
  // Registered before Nest installs its body parser, including malformed requests.
  app.use((req: Request, res: Response, next: NextFunction) => {
    req.id = requestId(req, res);
    next();
  });
  // Give the draft endpoint room for its revision and JSON envelope.
  app.useBodyParser('json', {
    limit: MAX_DESIGN_DOCUMENT_BYTES + 1024,
    type: (req) =>
      req.method === 'PUT' &&
      /^\/brands\/[^/]+\/posts\/[^/]+\/design\/draft\/?(?:\?|$)/i.test(req.url ?? '') &&
      req.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase() === 'application/json',
  });
  app.useBodyParser('json', { limit: JSON_BODY_LIMIT });
  if (config.CORS_ORIGINS.length > 0) {
    app.enableCors({
      origin: [...config.CORS_ORIGINS],
      methods: ['GET', 'POST', 'PUT', 'PATCH'],
      allowedHeaders: ['Content-Type', 'X-Request-Id'],
      exposedHeaders: ['X-Request-Id', 'Content-Disposition'],
      maxAge: 600,
    });
  }
}

export async function createHttpApp(config: AppConfig, stream?: DestinationStream) {
  const app = await NestFactory.create<NestExpressApplication>(
    AppModule.register(config, stream),
    Object.assign(new NestApplicationContextOptions(), {
      bufferLogs: true,
      abortOnError: false,
    }),
  );
  configureHttpApp(app, config);
  app.enableShutdownHooks();
  return app;
}
