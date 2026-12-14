import { WorkspaceSettingsRepository } from '../src/db/workspace-settings.repository.js';
import { NestApplicationContextOptions } from '@nestjs/common/interfaces/nest-application-context-options.interface.js';
import 'reflect-metadata';
import { Controller, Get } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { Writable } from 'node:stream';
import { PinoLogger } from 'nestjs-pino';
import request from 'supertest';
import { z } from 'zod';
import { captureContractResponses, registeredRoutes } from './openapi-http.js';
import { routes } from '../src/openapi/routes.js';
import { AiOperationsRepository } from '../src/ai-integration/ai-operations.repository.js';
import type { AiOperation } from '../src/ai-integration/ai-operations.repository.js';
import { AiOperationsService } from '../src/ai-integration/ai-operations.service.js';
import { hashInput } from '../src/ai-integration/input-hash.js';
import { InputSnapshotsRepository } from '../src/ai-integration/input-snapshots.repository.js';
import { OutboxRepository } from '../src/ai-integration/outbox.repository.js';
import { ProposalsRepository } from '../src/ai-integration/proposals.repository.js';
import { OperationsService } from '../src/ai-integration/operations.service.js';
import { BrandsRepository } from '../src/db/brands.repository.js';
import { FactsRepository } from '../src/knowledge/facts.repository.js';
import type { brands } from '../src/db/schema/brands.js';
import {
  DuplicateRecordError,
  RevisionConflictError,
} from '../src/common/errors/persistence.errors.js';
import { StrategyAiRepository } from '../src/strategy/strategy-ai.repository.js';
import { StrategyAnswersRepository } from '../src/strategy/strategy-answers.repository.js';
import { strategyQuestions, strategySections } from '../src/strategy/question-catalog.js';
import type { strategyAnswerRevisions } from '../src/db/schema/strategy.js';
import { DATABASE } from '../src/db/db.js';
import { EL_OS_BRAND_ID } from '../src/db/seed-data.js';
import { AppModule } from '../src/app.module.js';
import { configureHttpApp } from '../src/bootstrap.js';
import { parseConfig } from '../src/config/config.js';
import { HEALTH_CHECKS } from '../src/health/health.service.js';
import { FollowUpQuestionsRepository } from '../src/knowledge/follow-up-questions.repository.js';
import { validEnv } from './fixtures.js';

const operationId = '019a8f00-0000-7000-8000-000000000002';
const operationPath = `/brands/${EL_OS_BRAND_ID}/operations`;
const echoBody = { type: 'system.echo', input: { message: 'hello' } };
const corsOrigin = 'http://127.0.0.1:4173';
const config = parseConfig({ ...validEnv, CORS_ORIGINS: corsOrigin });
const transaction = {};
const { jest } = import.meta;

@Controller('test-error')
class ErrorController {
  @Get()
  fail(): never {
    // Shaped like a Drizzle query error: the message carries SQL and parameters, and the
    // driver error with the Postgres code is its cause.
    const driver = Object.assign(new Error('invalid input syntax for type uuid: "secret-param"'), {
      code: '22P02',
    });
    const error = new Error(
      `secret SQL: ${validEnv.AI_SHARED_SECRET}\nparams: secret-param\nat secret-place`,
      {
        cause: driver,
      },
    );
    error.name = 'DrizzleQueryError';
    throw error;
  }
}

describe('HTTP foundation', () => {
  it('returns 404 for the strategy package of an unknown brand', async () => {
    await request(app.getHttpServer())
      .get(`/brands/${operationId}/strategy/package`)
      .set('x-request-id', 'package-missing')
      .expect(404, {
        error: { code: 'NOT_FOUND', message: 'Brand not found', request_id: 'package-missing' },
      });
  });
  let app: NestExpressApplication;
  let output: string;
  let unavailable: boolean;
  let createOperation: jest.SpiedFunction<AiOperationsService['create']>;
  const getByRequestId = jest.fn<Promise<AiOperation | undefined>, [string, string]>();
  const readRevision = jest.fn<Promise<number | undefined>, [string, string]>();
  const insertSnapshot = jest.fn();
  const listBrands = jest.fn<
    ReturnType<BrandsRepository['list']>,
    Parameters<BrandsRepository['list']>
  >();
  const createBrand = jest.fn<
    ReturnType<BrandsRepository['create']>,
    Parameters<BrandsRepository['create']>
  >();
  const brand: typeof brands.$inferSelect = {
    id: EL_OS_BRAND_ID,
    slug: 'el-os',
    name: 'EL-OS',
    revision: 1,
    createdAt: new Date('2026-11-23T00:00:00.000Z'),
    updatedAt: new Date('2026-11-23T00:00:00.000Z'),
  };
  const publicBrand = {
    id: brand.id,
    slug: brand.slug,
    name: brand.name,
    created_at: brand.createdAt.toISOString(),
  };
  const findBrand = jest.fn<
    ReturnType<BrandsRepository['getById']>,
    Parameters<BrandsRepository['getById']>
  >();
  const listAnswers = jest.fn<
    ReturnType<StrategyAnswersRepository['listCurrent']>,
    Parameters<StrategyAnswersRepository['listCurrent']>
  >();
  const appendAnswer = jest.fn<
    ReturnType<StrategyAnswersRepository['append']>,
    Parameters<StrategyAnswersRepository['append']>
  >();
  const savedAnswer: typeof strategyAnswerRevisions.$inferSelect = {
    id: operationId,
    brandId: EL_OS_BRAND_ID,
    questionId: 'B1',
    revision: 1,
    state: 'answered',
    value: { 'p.name.display': 'EL-OS' },
    createdAt: brand.createdAt,
  };
  const publicAnswer = {
    question_id: savedAnswer.questionId,
    state: savedAnswer.state,
    revision: savedAnswer.revision,
    value: savedAnswer.value,
    updated_at: savedAnswer.createdAt.toISOString(),
  };
  let operation: AiOperation;
  let validateResponses: () => void;

  beforeEach(async () => {
    output = '';
    unavailable = false;
    findBrand
      .mockReset()
      .mockImplementation((brandId, id) =>
        Promise.resolve(brandId === brand.id && id === brand.id ? brand : undefined),
      );
    listAnswers.mockReset().mockResolvedValue([savedAnswer]);
    appendAnswer.mockReset().mockResolvedValue(savedAnswer);
    listBrands.mockReset().mockResolvedValue([brand]);
    createBrand
      .mockReset()
      .mockResolvedValue({ ...brand, slug: 'el-os-sport', name: 'EL-OS Sport' });
    const timestamp = new Date('2026-11-20T00:00:00.000Z');
    operation = {
      id: operationId,
      brandId: EL_OS_BRAND_ID,
      requestId: '019a8f00-0000-7000-8000-000000000003',
      snapshotId: '019a8f00-0000-7000-8000-000000000004',
      inputHash: 'a'.repeat(64),
      type: 'system.echo',
      state: 'running',
      step: 'checking',
      failureCode: null,
      failureReason: null,
      aiOperationId: 'ai-1',
      attempts: 1,
      leaseExpiresAt: null,
      nextAttemptAt: null,
      deadlineAt: new Date(timestamp.getTime() + 600_000),
      firstStartedAt: null,
      aiDurationMs: null,
      finishLoggedAt: null,
      startedAt: timestamp,
      finishedAt: null,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    getByRequestId.mockReset().mockResolvedValue(undefined);
    readRevision.mockImplementation((brand, id) =>
      Promise.resolve(brand === EL_OS_BRAND_ID && id === brand ? 2 : undefined),
    );
    insertSnapshot.mockReset().mockResolvedValue({ id: operation.snapshotId });
    const find = (brand: string, id: string) =>
      Promise.resolve(brand === operation.brandId && id === operation.id ? operation : undefined);
    const stream = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        output += chunk.toString();
        callback();
      },
    });
    const module = await Test.createTestingModule({
      imports: [AppModule.register(config, stream)],
      controllers: [ErrorController],
    })
      .overrideProvider(WorkspaceSettingsRepository)
      .useValue({
        get: () =>
          Promise.resolve({
            id: 'workspace',
            timezone: 'Europe/London',
            defaultCustomerAction: 'message',
            revision: 1,
            createdAt: new Date('2026-11-24T10:00:00Z'),
            updatedAt: new Date('2026-11-24T10:00:00Z'),
          }),
        update: () => Promise.resolve(),
        today: () => Promise.resolve('2026-11-24'),
      })
      .overrideProvider(BrandsRepository)
      .useValue({
        getById: findBrand,
        getRevisionForShare: readRevision,
        lockForStrategy: (brandId: string) => findBrand(brandId, brandId),
        list: listBrands,
        create: createBrand,
      })
      .overrideProvider(StrategyAnswersRepository)
      .useValue({
        listCurrent: listAnswers,
        append: appendAnswer,
        getCurrent: () => Promise.resolve(undefined),
      })
      .overrideProvider(StrategyAiRepository)
      .useValue({ listSuggestions: () => Promise.resolve([]) })
      .overrideProvider(FollowUpQuestionsRepository)
      .useValue({ openForStrategyQuestion: () => Promise.resolve([]) })
      .overrideProvider(FactsRepository)
      .useValue({
        list: () => Promise.resolve([]),
        existingIds: () => Promise.resolve(new Set()),
      })
      .overrideProvider(InputSnapshotsRepository)
      .useValue({ insert: insertSnapshot })
      .overrideProvider(OutboxRepository)
      .useValue({ insert: () => Promise.resolve() })
      .overrideProvider(AiOperationsRepository)
      .useValue({
        getById: find,
        getForUpdate: find,
        getByRequestId,
        insert: () => Promise.resolve(operation),
        transition: () => Promise.resolve({ ...operation, state: 'cancelled' }),
      })
      .overrideProvider(ProposalsRepository)
      .useValue({ listForOperation: () => Promise.resolve([]) })
      .overrideProvider(DATABASE)
      .useValue({
        transaction: (callback: (tx: typeof transaction) => Promise<unknown>) =>
          callback(transaction),
      })
      .overrideProvider(HEALTH_CHECKS)
      .useValue({
        postgres: () => Promise.resolve(),
        redis: () => (unavailable ? Promise.reject(new Error('secret')) : Promise.resolve()),
        s3: () => Promise.resolve(),
      })
      .compile();
    createOperation = jest.spyOn(module.get(AiOperationsService), 'create');
    app = module.createNestApplication<NestExpressApplication>(
      Object.assign(new NestApplicationContextOptions(), { bufferLogs: true }),
    );
    validateResponses = captureContractResponses(app.getHttpAdapter().getInstance());
    configureHttpApp(app, config);
    await app.init();
    app.flushLogs();
    output = '';
  });

  afterEach(async () => {
    await app.close();
    validateResponses();
  });

  it('answers a CORS preflight for an allowed origin', async () => {
    const response = await request(app.getHttpServer())
      .options(operationPath)
      .set('Origin', corsOrigin)
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'content-type')
      .expect(204);
    expect(response.headers['access-control-allow-origin']).toBe(corsOrigin);
    expect(response.headers['access-control-allow-methods']).toContain('POST');
  });

  it('serves the strategy question catalog in the questions schema', async () => {
    await request(app.getHttpServer())
      .get('/strategy/questions')
      .expect(200, { sections: strategySections });
  });

  it('lists strategy answers in the answers schema', async () => {
    await request(app.getHttpServer())
      .get(`/brands/${EL_OS_BRAND_ID}/strategy/answers`)
      .expect(200, {
        answers: strategyQuestions.map((question) =>
          question.id === 'B1'
            ? publicAnswer
            : {
                question_id: question.id,
                state: 'empty',
                revision: 0,
                value: {},
                updated_at: null,
              },
        ),
      });
    expect(findBrand).toHaveBeenCalledWith(EL_OS_BRAND_ID, EL_OS_BRAND_ID, {});
    expect(listAnswers).toHaveBeenCalledWith(EL_OS_BRAND_ID, {});
  });

  it('saves a strategy answer in the answer schema', async () => {
    await request(app.getHttpServer())
      .put(`/brands/${EL_OS_BRAND_ID}/strategy/answers/B1`)
      .send({ expected_revision: 0, decide_later: false, value: savedAnswer.value })
      .expect(200, publicAnswer);
    expect(appendAnswer).toHaveBeenCalledWith(
      EL_OS_BRAND_ID,
      { questionId: 'B1', expectedRevision: 0, state: 'answered', value: savedAnswer.value },
      transaction,
    );
  });

  it('returns 409 REVISION_CONFLICT for a stale strategy save', async () => {
    appendAnswer.mockRejectedValueOnce(new RevisionConflictError());
    await request(app.getHttpServer())
      .put(`/brands/${EL_OS_BRAND_ID}/strategy/answers/B1`)
      .set('x-request-id', 'stale-answer')
      .send({ expected_revision: 0, decide_later: false, value: savedAnswer.value })
      .expect(409, {
        error: {
          code: 'REVISION_CONFLICT',
          message: 'The answer has changed since it was loaded.',
          request_id: 'stale-answer',
        },
      });
  });

  it('returns 404 for strategy answers of an unknown brand', async () => {
    await request(app.getHttpServer())
      .get(`/brands/${operationId}/strategy/answers`)
      .set('x-request-id', 'missing-strategy-brand')
      .expect(404, {
        error: {
          code: 'NOT_FOUND',
          message: 'Brand not found',
          request_id: 'missing-strategy-brand',
        },
      });
    expect(listAnswers).not.toHaveBeenCalled();
  });

  it('accepts a JSON body above the old 100 kB limit', async () => {
    await request(app.getHttpServer())
      .put(`/brands/${EL_OS_BRAND_ID}/strategy/answers/B1`)
      .set('x-request-id', 'large-answer')
      .send({
        expected_revision: 0,
        decide_later: false,
        value: { 'p.name.display': 'x'.repeat(300_000) },
      })
      .expect(400, {
        error: { code: 'BAD_REQUEST', message: 'Invalid answer', request_id: 'large-answer' },
      });
    expect(appendAnswer).not.toHaveBeenCalled();
  });

  it('allows PUT in a CORS preflight for saving strategy answers', async () => {
    const response = await request(app.getHttpServer())
      .options(`/brands/${EL_OS_BRAND_ID}/strategy/answers/B1`)
      .set('Origin', corsOrigin)
      .set('Access-Control-Request-Method', 'PUT')
      .expect(204);
    expect(response.headers['access-control-allow-origin']).toBe(corsOrigin);
    expect(response.headers['access-control-allow-methods']).toContain('PUT');
  });

  it('lists brands in the brand-list contract', async () => {
    await request(app.getHttpServer())
      .get('/brands')
      .expect(200, { brands: [publicBrand] });
    expect(listBrands).toHaveBeenCalledTimes(1);
  });

  it('creates a brand from a trimmed name and derives its slug', async () => {
    await request(app.getHttpServer())
      .post('/brands')
      .send({ name: '  EL-OS Sport ' })
      .expect(201, { ...publicBrand, slug: 'el-os-sport', name: 'EL-OS Sport' });
    expect(createBrand).toHaveBeenCalledWith({ slug: 'el-os-sport', name: 'EL-OS Sport' });
  });

  it('returns 409 BRAND_EXISTS for a taken slug', async () => {
    createBrand.mockRejectedValueOnce(new DuplicateRecordError());
    await request(app.getHttpServer())
      .post('/brands')
      .set('x-request-id', 'duplicate-brand')
      .send({ name: 'EL-OS Sport' })
      .expect(409, {
        error: {
          code: 'BRAND_EXISTS',
          message: 'A brand with this name, or one too similar to it, already exists.',
          request_id: 'duplicate-brand',
        },
      });
  });

  it('rejects invalid brand names without echoing them', async () => {
    for (const body of [
      {},
      { name: '' },
      { name: '   ' },
      { name: 'x'.repeat(81) },
      { name: 'x', extra: 1 },
      { name: '!!!' },
    ]) {
      const response = await request(app.getHttpServer())
        .post('/brands')
        .set('x-request-id', 'invalid-brand')
        .send(body)
        .expect(400, {
          error: {
            code: 'BAD_REQUEST',
            message:
              body.name === '!!!'
                ? 'The brand name needs at least one letter or digit.'
                : 'Invalid brand name',
            request_id: 'invalid-brand',
          },
        });
      if (body.name) expect(JSON.stringify(response.body)).not.toContain(body.name);
    }
    expect(createBrand).not.toHaveBeenCalled();
  });

  it('adds CORS headers to a GET for an allowed origin and exposes X-Request-Id', async () => {
    const response = await request(app.getHttpServer())
      .get(`${operationPath}/${operationId}`)
      .set('Origin', corsOrigin)
      .expect(200);
    expect(response.headers['access-control-allow-origin']).toBe(corsOrigin);
    expect(response.headers['access-control-expose-headers']).toBe(
      'X-Request-Id,Content-Disposition',
    );
    expect(response.headers['x-request-id']).toBeDefined();
  });

  it('sends no CORS headers for an origin not in the list', async () => {
    const response = await request(app.getHttpServer())
      .get('/health')
      .set('Origin', 'http://example.com')
      .expect(200);
    expect(response.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('sends no CORS headers when CORS_ORIGINS is empty', async () => {
    const module = await Test.createTestingModule({
      imports: [AppModule.register(parseConfig(validEnv))],
    }).compile();
    const isolated = module.createNestApplication<NestExpressApplication>();
    configureHttpApp(isolated, { CORS_ORIGINS: [] });
    try {
      await isolated.init();
      const response = await request(isolated.getHttpServer())
        .get('/health')
        .set('Origin', corsOrigin)
        .expect(200);
      expect(response.headers['access-control-allow-origin']).toBeUndefined();
    } finally {
      await isolated.close();
    }
  });

  it('registers exactly the routes in the public API registry', () => {
    const actual = registeredRoutes(app.getHttpAdapter().getInstance()).filter(
      (route) => route !== 'get /test-error',
    );
    const documented = routes.map(({ method, path }) => `${method} ${path}`).sort();
    expect(actual).toEqual(documented);
  });

  it('serializes a running operation and cancels it', async () => {
    const body = {
      id: operation.id,
      type: 'system.echo',
      state: 'running',
      failure: null,
      proposal: null,
      created_at: operation.createdAt.toISOString(),
      updated_at: operation.updatedAt.toISOString(),
      finished_at: null,
    };
    await request(app.getHttpServer()).get(`${operationPath}/${operationId}`).expect(200, body);
    await request(app.getHttpServer())
      .post(`${operationPath}/${operationId}/cancel`)
      .expect(200, { ...body, state: 'cancelled' });
  });

  it('returns the public error contract for an unexpected operation read failure', async () => {
    jest.spyOn(app.get(OperationsService), 'get').mockRejectedValueOnce(new Error('secret SQL'));
    await request(app.getHttpServer())
      .get(`${operationPath}/${operationId}`)
      .set('x-request-id', 'operation-failure')
      .expect(500, {
        error: {
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Internal server error',
          request_id: 'operation-failure',
        },
      });
  });

  it('describes malformed JSON errors on a registered route', async () => {
    await request(app.getHttpServer())
      .post(operationPath)
      .set('content-type', 'application/json')
      .send('{invalid')
      .expect(400);
  });

  it('describes oversized body errors from the HTTP parser', async () => {
    await request(app.getHttpServer())
      .post(operationPath)
      .send({ type: 'system.echo', input: { message: 'x'.repeat(600_000) } })
      .expect(413);
  });

  it('describes unsupported JSON charset errors from the HTTP parser', async () => {
    await request(app.getHttpServer())
      .post(operationPath)
      .set('content-type', 'application/json; charset=iso-8859-1')
      .send('{}')
      .expect(415);
  });

  it('serves liveness and a healthy readiness report', async () => {
    await request(app.getHttpServer()).get('/health').expect(200, { status: 'ok' });
    await request(app.getHttpServer()).get('/health/live').expect(200, { status: 'ok' });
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
          request_id: 'ready-123',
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
      .set('X-Service-Secret', validEnv.AI_SHARED_SECRET)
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
          'x-service-secret': 'actual-ai-header-secret',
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
    expect(output).not.toContain('actual-ai-header-secret');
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
          request_id: 'error-123',
        },
      });
    expect(output).toContain('Unhandled HTTP error');
    expect(output).toContain('error-123');
    expect(output).not.toContain(validEnv.AI_SHARED_SECRET);
    expect(output).not.toContain('secret SQL');
    expect(output).not.toContain('secret-param');
    expect(output).not.toContain('secret-place');
    const logged = JSON.parse(
      output
        .trim()
        .split('\n')
        .find((line) => line.includes('Unhandled HTTP error')) ?? '{}',
    ) as Record<string, unknown>;
    expect(logged).toMatchObject({
      request_id: 'error-123',
      error_name: 'DrizzleQueryError',
      error_code: '22P02',
    });
    const frames = logged.error_frames;
    expect(Array.isArray(frames) && frames.length > 0).toBe(true);
    expect((frames as string[]).every((line) => /^at /.test(line))).toBe(true);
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
          request_id: 'bad-json-123',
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
          request_id: 'missing-123',
        },
      });
  });

  it('rejects an unknown operation field without echoing its value', async () => {
    await request(app.getHttpServer())
      .post(operationPath)
      .set('x-request-id', 'invalid-operation')
      .send({ type: 'system.echo', input: { message: 'example' }, unknown: 'private input' })
      .expect(400, {
        error: {
          code: 'BAD_REQUEST',
          message: 'Invalid operation input',
          request_id: 'invalid-operation',
        },
      });
    expect(output).not.toContain('private input');
  });

  it.each([
    { ...echoBody, type: 'parse_document' },
    { ...echoBody, input: ['hello'] },
    { ...echoBody, input: { message: '' } },
    { ...echoBody, input: { message: 'hello', extra: 'unexpected' } },
    { ...echoBody, input: { message: 'hello', mock_scenario: 'unknown' } },
    { ...echoBody, input: { message: 7 } },
    { ...echoBody, expected_revision: 0 },
    { ...echoBody, expected_revision: 1.5 },
    { ...echoBody, request_id: 'not-a-uuid' },
  ])('validates the transport and the echo contract (%p)', async (body) => {
    await request(app.getHttpServer())
      .post(operationPath)
      .set('x-request-id', 'validation')
      .send(body)
      .expect(400, {
        error: {
          code: 'BAD_REQUEST',
          message: 'Invalid operation input',
          request_id: 'validation',
        },
      });
    expect(createOperation).not.toHaveBeenCalled();
  });

  it('validates the create path and distinguishes an unknown brand', async () => {
    await request(app.getHttpServer()).post('/brands/bad/operations').send(echoBody).expect(400);
    await request(app.getHttpServer())
      .post(`/brands/${operationId}/operations`)
      .set('x-request-id', 'brand-missing')
      .send(echoBody)
      .expect(404, {
        error: { code: 'NOT_FOUND', message: 'Brand not found', request_id: 'brand-missing' },
      });
    expect(insertSnapshot).not.toHaveBeenCalled();
  });

  it('passes a revision reference, stable request ID, and ten-minute deadline to creation', async () => {
    const spy = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      const input = { message: 'hello', mock_scenario: 'slow' };
      await request(app.getHttpServer())
        .post(operationPath)
        .send({ type: 'system.echo', input, expected_revision: 2, request_id: operation.requestId })
        .expect(202, { operation_id: operation.id });
      expect(createOperation.mock.calls[0]?.slice(0, 2)).toEqual([
        EL_OS_BRAND_ID,
        {
          type: 'system.echo',
          input,
          requestId: operation.requestId,
          dependsOn: [{ record_type: 'brand', record_id: EL_OS_BRAND_ID, revision: 2 }],
          deadlineAt: new Date(1_600_000),
        },
      ]);
      expect(readRevision).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('uses a UUID and an empty dependency list for a plain create', async () => {
    await request(app.getHttpServer())
      .post(operationPath)
      .send(echoBody)
      .expect(202, { operation_id: operation.id });
    const args = createOperation.mock.calls[0]?.[1];
    expect(z.uuid().safeParse(args?.requestId).success).toBe(true);
    expect(args?.dependsOn).toEqual([]);
  });

  it('returns the revision and idempotency conflict codes', async () => {
    await request(app.getHttpServer())
      .post(operationPath)
      .set('x-request-id', 'revision-conflict')
      .send({ ...echoBody, expected_revision: 1 })
      .expect(409, {
        error: {
          code: 'REVISION_CONFLICT',
          message: 'The brand revision has changed',
          request_id: 'revision-conflict',
        },
      });
    expect(insertSnapshot).not.toHaveBeenCalled();
    getByRequestId.mockResolvedValueOnce(operation);
    await request(app.getHttpServer())
      .post(operationPath)
      .set('x-request-id', 'idempotency-conflict')
      .send(echoBody)
      .expect(409, {
        error: {
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'Request ID conflicts with an existing request',
          request_id: 'idempotency-conflict',
        },
      });
  });

  it('returns an identical idempotent replay without reading the new brand revision', async () => {
    const dependsOn = [{ record_type: 'brand', record_id: EL_OS_BRAND_ID, revision: 1 }];
    getByRequestId.mockResolvedValueOnce({
      ...operation,
      inputHash: hashInput(echoBody.input, dependsOn),
    });
    await request(app.getHttpServer())
      .post(operationPath)
      .send({ ...echoBody, expected_revision: 1, request_id: operation.requestId })
      .expect(202, { operation_id: operation.id });
    expect(readRevision).not.toHaveBeenCalled();
    expect(insertSnapshot).not.toHaveBeenCalled();
  });

  it('returns a plain not-found envelope for malformed and missing operation IDs', async () => {
    for (const id of ['invalid-operation-id', operation.snapshotId]) {
      const body = {
        error: {
          code: 'NOT_FOUND',
          message: 'Operation not found',
          request_id: 'operation-missing',
        },
      };
      await request(app.getHttpServer())
        .get(`${operationPath}/${id}`)
        .set('x-request-id', 'operation-missing')
        .expect(404, body);
      await request(app.getHttpServer())
        .post(`${operationPath}/${id}/cancel`)
        .set('x-request-id', 'operation-missing')
        .expect(404, body);
    }
  });

  it.each(['succeeded', 'failed'] as const)(
    'returns OPERATION_FINISHED from cancel for %s',
    async (state) => {
      operation.state = state;
      await request(app.getHttpServer())
        .post(`${operationPath}/${operationId}/cancel`)
        .set('x-request-id', 'finished-operation')
        .expect(409, {
          error: {
            code: 'OPERATION_FINISHED',
            message: 'The operation has already finished',
            request_id: 'finished-operation',
          },
        });
    },
  );
});
