import { Module } from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import { LoggerModule } from 'nestjs-pino';
import type { DestinationStream } from 'pino';
import type { IncomingMessage } from 'node:http';
import { AI_SECRET_HEADER } from '../common/ai-service-auth.js';
import { APP_CONFIG } from '../config/config.js';
import type { AppConfig } from '../config/config.js';
import { requestId } from './request-id.js';

@Module({})
export class LoggingModule {
  static register(stream?: DestinationStream): DynamicModule {
    return {
      module: LoggingModule,
      imports: [
        LoggerModule.forRootAsync({
          inject: [APP_CONFIG],
          useFactory: (config: AppConfig) => ({
            pinoHttp: [
              {
                level: config.LOG_LEVEL,
                genReqId: requestId,
                customAttributeKeys: { reqId: 'request_id' },
                customProps: (req) => ({ request_id: req.id }),
                // An allowlist excludes headers, bodies, query strings and presigned URLs.
                serializers: {
                  req: (req: { raw: IncomingMessage; id: string }) => ({
                    id: req.id,
                    method: req.raw.method,
                    // Path only: query strings may carry tokens or presigned parameters.
                    path: (req.raw.url ?? '').split('?')[0],
                  }),
                  err: () => ({ type: 'Error', message: 'Internal error' }),
                },
                redact: {
                  paths: [
                    'req.headers.authorization',
                    'req.headers.cookie',
                    `req.headers["${AI_SECRET_HEADER}"]`,
                    'res.headers["set-cookie"]',
                    'headers.authorization',
                    'headers.cookie',
                    `headers["${AI_SECRET_HEADER}"]`,
                    'headers["set-cookie"]',
                    ...[
                      'DATABASE_URL',
                      'REDIS_URL',
                      'S3_ENDPOINT',
                      'AI_SERVICE_URL',
                      'AWS_ACCESS_KEY_ID',
                      'AWS_SECRET_ACCESS_KEY',
                      'AI_SHARED_SECRET',
                    ].flatMap((name) => [name, `*.${name}`]),
                  ],
                  censor: '[REDACTED]',
                },
              },
              stream ?? process.stdout,
            ],
          }),
        }),
      ],
      exports: [LoggerModule],
    };
  }
}
