import { NestApplicationContextOptions } from '@nestjs/common/interfaces/nest-application-context-options.interface.js';
import 'reflect-metadata';
import { Controller, Get } from '@nestjs/common';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Server } from 'node:http';
import { Writable } from 'node:stream';
import { PinoLogger } from 'nestjs-pino';
import request from 'supertest';
import { z } from 'zod';
import { AppModule } from '../src/app.module.js';
import { configureHttpApp } from '../src/bootstrap.js';
import { parseConfig } from '../src/config/config.js';
import { HEALTH_CHECKS } from '../src/health/health.service.js';
import { AI_SECRET_HEADER } from '../src/logging/logging.module.js';
import { validEnv } from './fixtures.js';

@Controller('test-error')
class ErrorController {
  @Get()
  fail(): never {
    throw new Error(`secret SQL: ${validEnv.AI_SHARED_SECRET}`);
  }
}

describe('HTTP foundation', () => {
  let app: INestApplication<Server>;
  let output: string;
  let unavailable: boolean;

  beforeEach(async () => {
    output = '';
    unavailable = false;
    const stream = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        output += chunk.toString();
        callback();
      },
    });
    const module = await Test.createTestingModule({
      imports: [AppModule.register(parseConfig(validEnv), stream)],
      controllers: [ErrorController],
    })
      .overrideProvider(HEALTH_CHECKS)
      .useValue({
        postgres: () => Promise.resolve(),
        redis: () => (unavailable ? Promise.reject(new Error('secret')) : Promise.resolve()),
        s3: () => Promise.resolve(),
      })
      .compile();
    app = module.createNestApplication<INestApplication<Server>>(
      Object.assign(new NestApplicationContextOptions(), { bufferLogs: true }),
    );
    configureHttpApp(app);
    await app.init();
    app.flushLogs();
    output = '';
  });

  afterEach(async () => {
    await app.close();
  });

  it('serves liveness and a healthy readiness report', async () => {
    await request(app.getHttpServer()).get('/health').expect(200, { status: 'ok' });
    await request(app.getHttpServer())
      .get('/health/ready')
      .expect(200, {
        status: 'ok',
        dependencies: { postgres: 'up', redis: 'up', s3: 'up' },
      });
  });

  it('returns 503 and dependency statuses in the common error envelope', async () => {
    unavailable = true;
    await request(app.getHttpServer())
      .get('/health/ready')
      .set('x-request-id', 'ready-123')
      .expect(503, {
        error: {
          code: 'DEPENDENCIES_UNAVAILABLE',
          message: 'Dependencies are unavailable',
          requestId: 'ready-123',
          details: {
            status: 'not_ready',
            dependencies: { postgres: 'up', redis: 'down', s3: 'up' },
          },
        },
      });
  });

  it('echoes a valid request ID and emits JSON logs with that ID and no secrets', async () => {
    await request(app.getHttpServer())
      .get(`/health?token=${validEnv.AI_SHARED_SECRET}`)
      .set('x-request-id', 'test-request_123')
      .set('authorization', 'Bearer authorization-secret')
      .set('cookie', 'session=cookie-secret')
      .set(AI_SECRET_HEADER, validEnv.AI_SHARED_SECRET)
      .expect('x-request-id', 'test-request_123')
      .expect(200);
    const entries = output
      .trim()
      .split('\n')
      .map((line) =>
        z.object({ level: z.number(), request_id: z.string() }).loose().parse(JSON.parse(line)),
      );
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.every((entry) => entry.request_id === 'test-request_123')).toBe(true);
    for (const secret of [validEnv.AI_SHARED_SECRET, 'authorization-secret', 'cookie-secret']) {
      expect(output).not.toContain(secret);
    }
  });

  it.each([undefined, 'contains spaces', 'x'.repeat(129)])('generates an ID for %s', async (id) => {
    const call = request(app.getHttpServer()).get('/health');
    if (id !== undefined) call.set('x-request-id', id);
    const response = await call.expect(200);
    expect(response.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('redacts configuration secrets and sensitive headers in structured application logs', async () => {
    (await app.resolve(PinoLogger)).info(
      {
        config: validEnv,
        headers: {
          authorization: 'authorization-secret',
          cookie: 'cookie-secret',
          [AI_SECRET_HEADER]: validEnv.AI_SHARED_SECRET,
          'set-cookie': 'response-cookie-secret',
        },
      },
      'Configuration redaction test',
    );
    for (const key of [
      'DATABASE_URL',
      'REDIS_URL',
      'AWS_ACCESS_KEY_ID',
      'AWS_SECRET_ACCESS_KEY',
      'AI_SHARED_SECRET',
    ] as const) {
      expect(output).not.toContain(validEnv[key]);
    }
    expect(output).not.toContain('authorization-secret');
    expect(output).not.toContain('cookie-secret');
    expect(output).toContain('[REDACTED]');
    expect(() => {
      JSON.parse(output);
    }).not.toThrow();
  });

  it('hides unknown errors, logs the failure and correlates the response', async () => {
    await request(app.getHttpServer())
      .get('/test-error')
      .set('x-request-id', 'error-123')
      .expect(500, {
        error: {
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Internal server error',
          requestId: 'error-123',
        },
      });
    expect(output).toContain('Unhandled HTTP error');
    expect(output).toContain('error-123');
    expect(output).not.toContain(validEnv.AI_SHARED_SECRET);
    expect(output).not.toContain('secret SQL');
    expect(output).not.toContain('stack');
  });

  it('correlates malformed JSON errors before body parsing', async () => {
    await request(app.getHttpServer())
      .post('/health')
      .set('content-type', 'application/json')
      .set('x-request-id', 'bad-json-123')
      .send('{invalid')
      .expect('x-request-id', 'bad-json-123')
      .expect(400, {
        error: {
          code: 'BAD_REQUEST',
          message: 'Request could not be completed',
          requestId: 'bad-json-123',
        },
      });
  });

  it('formats framework 404 responses consistently', async () => {
    await request(app.getHttpServer())
      .get('/missing')
      .set('x-request-id', 'missing-123')
      .expect(404, {
        error: {
          code: 'NOT_FOUND',
          message: 'Request could not be completed',
          requestId: 'missing-123',
        },
      });
  });
});
