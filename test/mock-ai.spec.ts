import 'reflect-metadata';
import { Controller, Get } from '@nestjs/common';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { NestApplicationContextOptions } from '@nestjs/common/interfaces/nest-application-context-options.interface.js';
import {
  fixtures,
  operationSchemas,
  validate,
  validateOperationOutput,
  type ContentGenerateVisualDraftInput,
  type ErrorInfo,
  type OperationRequest,
  type OperationResult,
  type OperationType,
  type OperationStatus,
  type OperationSubmission,
  type SystemEchoInput,
} from '@elcode-org/contracts';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { Writable } from 'node:stream';
import request from 'supertest';
import type { Response, Test as HttpTest } from 'supertest';
import { configureMockAiApp } from '../src/mock-ai/bootstrap.js';
import { parseMockAiConfig } from '../src/mock-ai/config.js';
import { MockAiModule } from '../src/mock-ai/mock-ai.module.js';
import { MOCK_CLOCK } from '../src/mock-ai/clock.js';

interface Bodies {
  error: ErrorInfo;
  'operation-request': OperationRequest;
  'operation-submission': OperationSubmission;
  'operation-status': OperationStatus;
  'operation-result': OperationResult;
}

function isContract<N extends keyof Bodies>(name: N, body: unknown): body is Bodies[N] {
  return validate(name, body).valid;
}

// Every HTTP response body goes through this envelope assertion.
function contractBody<N extends keyof Bodies>(response: Response, name: N): Bodies[N] {
  const body: unknown = response.body;
  expect(validate(name, body)).toEqual({ valid: true });
  if (!isContract(name, body)) throw new Error(`Invalid ${name} response`);
  return body;
}

function echoRequest(scenario?: SystemEchoInput['mock_scenario']): OperationRequest {
  const fixture = fixtures['operation-request']?.valid['system-echo'];
  if (!isContract('operation-request', fixture)) throw new Error('Invalid request fixture');
  return {
    ...structuredClone(fixture),
    request_id: randomUUID(),
    input: { message: 'hello', ...(scenario ? { mock_scenario: scenario } : {}) },
  };
}

const secret = 'test-only-mock-secret';
const config = parseMockAiConfig({ AI_SHARED_SECRET: secret, LOG_LEVEL: 'info' });

@Controller('unexpected')
class UnexpectedErrorController {
  @Get()
  fail(): never {
    throw new Error(`Never expose ${secret}`);
  }
}

describe('mock AI HTTP contract', () => {
  let app: INestApplication<Server>;
  let now: number;
  let logs: string;

  beforeEach(async () => {
    now = 1000;
    logs = '';
    const stream = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        logs += chunk.toString();
        callback();
      },
    });
    const module = await Test.createTestingModule({
      imports: [MockAiModule.register(config, stream)],
      controllers: [UnexpectedErrorController],
    })
      .overrideProvider(MOCK_CLOCK)
      .useValue({ now: () => now })
      .compile();
    app = module.createNestApplication<INestApplication<Server>>(
      Object.assign(new NestApplicationContextOptions(), { logger: false }),
    );
    configureMockAiApp(app);
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  function submit(body: string | object = echoRequest()): HttpTest {
    return request(app.getHttpServer())
      .post('/v1/operations')
      .set('X-Service-Secret', secret)
      .send(body);
  }

  function get(path: string): HttpTest {
    return request(app.getHttpServer()).get(path).set('X-Service-Secret', secret);
  }

  async function status(id: string): Promise<OperationStatus> {
    return contractBody(await get(`/v1/operations/${id}`).expect(200), 'operation-status');
  }

  async function cancel(id: string): Promise<OperationStatus> {
    return contractBody(
      await request(app.getHttpServer())
        .post(`/v1/operations/${id}/cancel`)
        .set('X-Service-Secret', secret)
        .expect(200),
      'operation-status',
    );
  }

  async function result(id: string): Promise<OperationResult> {
    return contractBody(await get(`/v1/operations/${id}/result`).expect(200), 'operation-result');
  }

  function error(response: Response, code: string, retryable: boolean): ErrorInfo {
    const body = contractBody(response, 'error');
    expect(body).toMatchObject({ code, retryable });
    return body;
  }

  it.each([undefined, 'success'] as const)(
    'runs the %s success scenario through queued, running and succeeded with correlated output',
    async (scenario) => {
      const body = echoRequest(scenario);
      const created = contractBody(await submit(body).expect(201), 'operation-submission');
      expect(created).toMatchObject({
        created: true,
        state: 'queued',
        request_id: body.request_id,
      });
      expect(validate('operation-id', created.operation_id)).toEqual({ valid: true });
      expect(await status(created.operation_id)).toMatchObject({
        state: 'running',
        progress_percent: 0,
      });
      error(
        await get(`/v1/operations/${created.operation_id}/result`).expect(409),
        'not_ready',
        true,
      );
      now += 299;
      expect(await status(created.operation_id)).toMatchObject({
        state: 'running',
        progress_percent: 99,
      });
      now += 1;
      expect(await status(created.operation_id)).toMatchObject({ state: 'succeeded' });
      const completed = await result(created.operation_id);
      expect(completed).toMatchObject({
        operation_id: created.operation_id,
        request_id: body.request_id,
        operation_type: body.operation_type,
        snapshot_id: body.snapshot_id,
        input_hash: body.input_hash,
        output: { message: 'hello' },
      });
      expect(validateOperationOutput('system.echo', completed.output)).toEqual({ valid: true });
      expect(validate('provenance', completed.provenance)).toEqual({ valid: true });
      expect(completed.provenance.model).toBe('mock-ai');
      expect(await cancel(created.operation_id)).toEqual(await status(created.operation_id));
    },
  );

  it('keeps slow progress below 100 until the configured slow delay elapses', async () => {
    const created = contractBody(
      await submit(echoRequest('slow')).expect(201),
      'operation-submission',
    );
    expect(await status(created.operation_id)).toMatchObject({
      state: 'running',
      progress_percent: 0,
    });
    now += 300000;
    expect(await status(created.operation_id)).toMatchObject({
      state: 'running',
      progress_percent: 50,
    });
    now += 299999;
    expect(await status(created.operation_id)).toMatchObject({
      state: 'running',
      progress_percent: 99,
    });
    now += 1;
    expect(await status(created.operation_id)).toMatchObject({ state: 'succeeded' });
    expect((await result(created.operation_id)).output).toEqual({ message: 'hello' });
  });

  it('drops the first submit_timeout socket after creating exactly one recoverable operation', async () => {
    const body = echoRequest('submit_timeout');
    await expect(submit(body)).rejects.toThrow(/socket hang up|ECONNRESET/);
    now += 150;
    const retry = contractBody(await submit(body).expect(200), 'operation-submission');
    expect(retry).toMatchObject({ created: false, request_id: body.request_id, state: 'running' });
    const again = contractBody(await submit(body).expect(200), 'operation-submission');
    expect(again.operation_id).toBe(retry.operation_id);
    expect(await status(retry.operation_id)).toMatchObject({
      state: 'running',
      progress_percent: 50,
    });
    now += 150;
    expect(await status(retry.operation_id)).toMatchObject({ state: 'succeeded' });
    expect((await result(retry.operation_id)).output).toEqual({ message: 'hello' });
  });

  it('returns one transient 503 without creating an operation, then creates normally', async () => {
    const body = echoRequest('transient_error');
    error(await submit(body).expect(503), 'unavailable', true);
    now += 1000;
    const retry = contractBody(await submit(body).expect(201), 'operation-submission');
    expect(retry).toMatchObject({ created: true, state: 'queued' });
    expect(await status(retry.operation_id)).toMatchObject({
      state: 'running',
      progress_percent: 0,
    });
    now += 300;
    expect(await status(retry.operation_id)).toMatchObject({ state: 'succeeded' });
    expect((await result(retry.operation_id)).output).toEqual({ message: 'hello' });
  });

  it('permanently fails with an unknown nonretryable code and cannot be cancelled or fetched', async () => {
    const created = contractBody(
      await submit(echoRequest('permanent_failure')).expect(201),
      'operation-submission',
    );
    expect(await status(created.operation_id)).toMatchObject({ state: 'running' });
    now += 300;
    const failed = await status(created.operation_id);
    expect(failed).toMatchObject({
      state: 'failed',
      error: { code: 'mock_permanent_failure', retryable: false },
    });
    expect(validate('operation-status-failed', failed)).toEqual({ valid: true });
    expect(await cancel(created.operation_id)).toEqual(failed);
    error(
      await get(`/v1/operations/${created.operation_id}/result`).expect(409),
      'not_ready',
      false,
    );
  });

  it('succeeds with an invalid_output result envelope whose output alone fails its schema', async () => {
    const created = contractBody(
      await submit(echoRequest('invalid_output')).expect(201),
      'operation-submission',
    );
    expect(await status(created.operation_id)).toMatchObject({ state: 'running' });
    now += 300;
    expect(await status(created.operation_id)).toMatchObject({ state: 'succeeded' });
    const completed = await result(created.operation_id);
    expect(validateOperationOutput('system.echo', completed.output).valid).toBe(false);
  });

  it.each(['hello', 'x'.repeat(1000), 'Mock invented claim.'])(
    'fabricates schema-valid content for input %#',
    async (message) => {
      const body = {
        ...echoRequest('fabricated_content'),
        input: { message, mock_scenario: 'fabricated_content' },
      };
      const created = contractBody(await submit(body).expect(201), 'operation-submission');
      expect(await status(created.operation_id)).toMatchObject({ state: 'running' });
      now += 300;
      expect(await status(created.operation_id)).toMatchObject({ state: 'succeeded' });
      const completed = await result(created.operation_id);
      expect(validateOperationOutput('system.echo', completed.output)).toEqual({ valid: true });
      expect(completed.output).not.toEqual({ message });
    },
  );

  const endpoints = [
    ['post', '/v1/operations'],
    ['get', '/v1/operations/unknown'],
    ['get', '/v1/operations/unknown/result'],
    ['post', '/v1/operations/unknown/cancel'],
    ['get', '/unknown-route'],
  ] as const;

  describe.each([undefined, 'wrong', 'wrong-but-longer-than-the-secret-value'])(
    'secret %s',
    (supplied) => {
      it.each(endpoints)('rejects %s %s before parsing or routing', async (method, path) => {
        const client = request(app.getHttpServer());
        const call = client[method](path).set('Content-Type', 'application/json');
        if (supplied !== undefined) call.set('X-Service-Secret', supplied);
        error(await call.send('{broken-json').expect(401), 'unauthorized', false);
      });
    },
  );

  it('rejects malformed JSON with safe validation details', async () => {
    const body = error(
      await submit('{broken-json').set('Content-Type', 'application/json').expect(400),
      'invalid_request',
      false,
    );
    expect(body.details).toBeDefined();
    expect(JSON.stringify(body)).not.toContain('{broken-json');
  });

  it.each([
    ['invalid envelope', {}],
    ['invalid echo input', { ...echoRequest(), input: { message: 42 } }],
    ['unknown operation type', { ...echoRequest(), operation_type: 'parse_document' }],
    [
      'invalid scenario',
      { ...echoRequest(), input: { message: 'hello', mock_scenario: 'unknown' } },
    ],
    ...Object.entries(fixtures['operation-request']?.invalid ?? {}),
  ])('rejects %s with validation details', async (_name, body) => {
    if (typeof body !== 'object' || body === null) throw new Error('Expected an object fixture');
    const invalid = error(await submit(body).expect(400), 'invalid_request', false);
    expect(invalid.details).toHaveProperty('errors', expect.any(Array));
  });

  it('returns the existing operation for the same hash and rejects a changed hash', async () => {
    const body = echoRequest();
    const first = contractBody(await submit(body).expect(201), 'operation-submission');
    const duplicate = contractBody(
      await submit({ ...body, input: { message: 'hash is not recomputed' } }).expect(200),
      'operation-submission',
    );
    expect(duplicate).toMatchObject({ created: false, operation_id: first.operation_id });
    error(
      await submit({ ...body, input_hash: `sha256:${'b'.repeat(64)}` }).expect(409),
      'request_conflict',
      false,
    );
    now += 300;
    const finished = contractBody(await submit(body).expect(200), 'operation-submission');
    expect(finished).toMatchObject({
      created: false,
      state: 'succeeded',
      operation_id: first.operation_id,
    });
    expect((await result(first.operation_id)).output).toEqual({ message: 'hello' });
  });

  it('creates exactly one operation under concurrent duplicate submits', async () => {
    const body = echoRequest();
    const responses = await Promise.all(Array.from({ length: 5 }, () => submit(body)));
    const submissions = responses.map((response) => {
      const submission = contractBody(response, 'operation-submission');
      expect(response.status).toBe(submission.created ? 201 : 200);
      return submission;
    });
    expect(responses.filter((response) => response.status === 201)).toHaveLength(1);
    expect(submissions.filter((submission) => submission.created)).toHaveLength(1);
    expect(new Set(submissions.map((submission) => submission.operation_id)).size).toBe(1);
  });

  it('cancels running work permanently, including after its original completion time', async () => {
    const created = contractBody(await submit().expect(201), 'operation-submission');
    expect(await status(created.operation_id)).toMatchObject({ state: 'running' });
    expect(await cancel(created.operation_id)).toMatchObject({ state: 'cancelled' });
    now += 300;
    expect(await status(created.operation_id)).toMatchObject({ state: 'cancelled' });
    expect(await cancel(created.operation_id)).toMatchObject({ state: 'cancelled' });
    error(
      await get(`/v1/operations/${created.operation_id}/result`).expect(409),
      'not_ready',
      false,
    );
  });

  it.each(['unknown', 'invalid!id', 'x'.repeat(201)])(
    'returns not_found for ID %s on every ID endpoint',
    async (id) => {
      error(await get(`/v1/operations/${id}`).expect(404), 'not_found', false);
      error(await get(`/v1/operations/${id}/result`).expect(404), 'not_found', false);
      error(
        await request(app.getHttpServer())
          .post(`/v1/operations/${id}/cancel`)
          .set('X-Service-Secret', secret)
          .expect(404),
        'not_found',
        false,
      );
    },
  );

  it('uses contract errors for unknown routes and unexpected exceptions without leaking data', async () => {
    error(await get('/unknown-route').expect(404), 'not_found', false);
    error(await get('/unexpected').expect(500), 'internal', true);
    const body = { ...echoRequest(), input: { message: 'private request body' } };
    contractBody(await submit(body).expect(201), 'operation-submission');
    expect(logs).not.toContain(secret);
    expect(logs).not.toContain('private request body');
    expect(logs).not.toContain('Never expose');
    expect(logs).not.toContain('stack');
    expect(logs).toContain('Unhandled mock AI error');
    for (const line of logs.trim().split('\n')) {
      expect(() => {
        JSON.parse(line);
      }).not.toThrow();
    }
  });

  function ingestionRequest(type: OperationType, fixtureName?: string): OperationRequest {
    // Without a name, the first valid input fixture (parse_document has no happy-path one).
    const valid = fixtures[operationSchemas[type].input]?.valid ?? {};
    const fixture = fixtureName === undefined ? Object.values(valid)[0] : valid[fixtureName];
    if (typeof fixture !== 'object' || fixture === null) throw new Error(`Missing ${type} input`);
    return {
      ...echoRequest(),
      operation_type: type,
      input: structuredClone(fixture),
    };
  }

  it.each(
    Object.keys(operationSchemas).filter(
      (type): type is OperationType =>
        type.startsWith('ingestion.') ||
        ['content.generate_captions', 'content.rewrite_caption_field', 'content.clarify'].includes(
          type,
        ),
    ),
  )('answers %s with a contract result built from its input', async (type) => {
    const body = ingestionRequest(type);
    const created = contractBody(await submit(body).expect(201), 'operation-submission');
    now += 300;
    expect(await status(created.operation_id)).toMatchObject({ state: 'succeeded' });
    const completed = await result(created.operation_id);
    expect(completed).toMatchObject({
      request_id: body.request_id,
      brand_id: body.brand_id,
      operation_type: type,
      input_hash: body.input_hash,
    });
    expect(validateOperationOutput(type, completed.output)).toEqual({ valid: true });
  });

  it.each(['file_unreadable', 'no_text_layer', 'unsupported_file_type', 'file_too_large'])(
    'fails parse_document and describe_photo with the %s file error after the delay',
    async (code) => {
      const requests = [
        ingestionRequest('ingestion.parse_document', 'signed-file'),
        ingestionRequest('ingestion.describe_photo'),
      ];
      for (const body of requests) {
        body.input = { ...body.input, file_name: `mock-${code}.file` };
        const created = contractBody(await submit(body).expect(201), 'operation-submission');
        expect(await status(created.operation_id)).toMatchObject({ state: 'running' });
        now += 300;
        expect(await status(created.operation_id)).toMatchObject({
          state: 'failed',
          error: { code, retryable: false },
        });
        error(
          await get(`/v1/operations/${created.operation_id}/result`).expect(409),
          'not_ready',
          false,
        );
      }
    },
  );

  it.each([
    ['content.regenerate_background', 'happy-path'],
    ['content.interpret_feedback', 'happy-path'],
    ['content.rewrite_caption_field', 'poster-layer'],
  ] as const)(
    'answers %s for design edits with the submitted request ID',
    async (type, fixture) => {
      const body = ingestionRequest(type, fixture);
      const created = contractBody(await submit(body).expect(201), 'operation-submission');
      now += 300;
      expect(await status(created.operation_id)).toMatchObject({ state: 'succeeded' });
      const completed = await result(created.operation_id);
      expect(completed).toMatchObject({ request_id: body.request_id, operation_type: type });
      expect(validateOperationOutput(type, completed.output)).toEqual({ valid: true });
    },
  );

  it('returns a visual draft with the request post ID and keys scoped to its operation', async () => {
    const body = ingestionRequest('content.generate_visual_draft', 'happy-path');
    const input = body.input as ContentGenerateVisualDraftInput;
    body.brand_id = input.snapshot.brand_id;
    body.snapshot_id = input.snapshot.snapshot_id;
    const created = contractBody(await submit(body).expect(201), 'operation-submission');
    now += 300;
    expect(await status(created.operation_id)).toMatchObject({ state: 'succeeded' });
    const completed = await result(created.operation_id);
    expect(validateOperationOutput(body.operation_type, completed.output)).toEqual({ valid: true });
    expect(completed.output).toMatchObject({
      design_document: { post_id: input.approved_caption.post_id },
      generated_assets: [
        { s3_key: `generated/${body.brand_id}/${created.operation_id}/seed_41_upscaled.png` },
        { s3_key: `generated/${body.brand_id}/${created.operation_id}/seed_43_upscaled.png` },
      ],
    });
  });

  it('reports fixed usage with finished content work and none for system.echo (D-49)', async () => {
    const visual = ingestionRequest('content.generate_visual_draft', 'happy-path');
    const input = visual.input as ContentGenerateVisualDraftInput;
    visual.brand_id = input.snapshot.brand_id;
    visual.snapshot_id = input.snapshot.snapshot_id;
    const draft = contractBody(await submit(visual).expect(201), 'operation-submission');
    const echo = contractBody(await submit(echoRequest()).expect(201), 'operation-submission');
    expect(await status(draft.operation_id)).not.toHaveProperty('usage');
    now += 300;
    expect(await status(draft.operation_id)).toMatchObject({
      state: 'succeeded',
      usage: {
        duration_ms: 300,
        entries: [
          { kind: 'text', model: 'mock-text', cost: '0.0125', currency: 'EGP' },
          { kind: 'image', model: 'mock-image', requests: 2, unpriced_requests: 1 },
        ],
      },
    });
    expect(await status(echo.operation_id)).not.toHaveProperty('usage');
  });

  it('reports usage with a failed content operation', async () => {
    const body = ingestionRequest('content.generate_visual_draft', 'happy-path');
    body.input = { ...body.input, background_mode: 'asset', selected_asset_ids: [] };
    const created = contractBody(await submit(body).expect(201), 'operation-submission');
    now += 300;
    expect(await status(created.operation_id)).toMatchObject({
      state: 'failed',
      usage: { entries: [{ kind: 'text' }, { kind: 'image' }] },
    });
  });

  it('reports needs_input when a visual draft calls for an asset without selecting one', async () => {
    const body = ingestionRequest('content.generate_visual_draft', 'happy-path');
    body.input = { ...body.input, background_mode: 'asset', selected_asset_ids: [] };
    const created = contractBody(await submit(body).expect(201), 'operation-submission');
    now += 300;
    expect(await status(created.operation_id)).toMatchObject({
      state: 'failed',
      error: { code: 'needs_input', details: { needs_input: ['selected_asset_ids'] } },
    });
  });
});

describe('mock AI configuration', () => {
  it('has independent defaults and validates explicit delays and port', () => {
    expect(parseMockAiConfig({ AI_SHARED_SECRET: secret })).toMatchObject({
      MOCK_AI_PORT: 8000,
      MOCK_AI_SUCCESS_DELAY_MS: 300,
      MOCK_AI_SLOW_DELAY_MS: 600000,
      LOG_LEVEL: 'info',
    });
    expect(
      parseMockAiConfig({
        AI_SHARED_SECRET: secret,
        MOCK_AI_PORT: '8123',
        MOCK_AI_SUCCESS_DELAY_MS: '10',
        MOCK_AI_SLOW_DELAY_MS: '100',
      }),
    ).toMatchObject({
      MOCK_AI_PORT: 8123,
      MOCK_AI_SUCCESS_DELAY_MS: 10,
      MOCK_AI_SLOW_DELAY_MS: 100,
    });
  });

  it.each([
    ['AI_SHARED_SECRET', ' '],
    ['MOCK_AI_PORT', '0'],
    ['MOCK_AI_PORT', '65536'],
    ['MOCK_AI_SUCCESS_DELAY_MS', '-1'],
    ['MOCK_AI_SLOW_DELAY_MS', '1.5'],
    ['LOG_LEVEL', 'verbose'],
  ])('rejects invalid %s without printing its value', (name, value) => {
    expect(() => parseMockAiConfig({ AI_SHARED_SECRET: secret, [name]: value })).toThrow(
      `Invalid configuration: ${name}`,
    );
  });

  it('fails at actual startup when AI_SHARED_SECRET is missing', async () => {
    const env = { ...process.env };
    delete env.AI_SHARED_SECRET;
    const child = spawn(process.execPath, ['dist/mock-ai/main.js'], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
    }, 4000);
    try {
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', resolve);
      });
      expect(code).toBe(1);
      expect(output.trim()).toBe('Invalid configuration: AI_SHARED_SECRET');
    } finally {
      clearTimeout(timer);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
  });
});
