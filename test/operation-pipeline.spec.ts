import { validate } from '@elcode-org/contracts';
import type { OperationRequest, OperationResult } from '@elcode-org/contracts';
import {
  AiServiceClient,
  AiServiceError,
  AiTransportError,
} from '../src/ai-integration/worker/ai-service.client.js';
import { validateResultEnvelope } from '../src/ai-integration/worker/operation-contract.js';
import { buildOperationRequest, validateResult } from './operation-handlers.js';
import {
  INITIAL_STATUS_BACKOFF_MS,
  nextStatusBackoff,
} from '../src/ai-integration/worker/operation-job.processor.js';
import { validEnv } from './fixtures.js';

const { jest } = import.meta;
const operation = {
  brandId: '019a8f00-0000-7000-8000-000000000009',
  type: 'system.echo' as const,
  requestId: '019a8f00-0000-7000-8000-000000000001',
  snapshotId: '019a8f00-0000-7000-8000-000000000002',
  inputHash: 'a'.repeat(64),
};
const snapshot = {
  input: { message: 'exact message' },
  dependsOn: [
    {
      record_type: 'brand',
      record_id: '019a8f00-0000-7000-8000-000000000003',
      revision: 4,
    },
  ],
};
const request: OperationRequest = {
  schema_version: 2,
  operation_type: operation.type,
  request_id: operation.requestId,
  brand_id: operation.brandId,
  snapshot_id: operation.snapshotId,
  input_hash: `sha256:${operation.inputHash}`,
  depends_on: snapshot.dependsOn,
  input: snapshot.input,
};
const aiOperationId = 'ai-test-id';
const result: OperationResult = {
  schema_version: 2,
  operation_id: aiOperationId,
  operation_type: request.operation_type,
  request_id: request.request_id,
  brand_id: request.brand_id,
  snapshot_id: request.snapshot_id,
  input_hash: request.input_hash,
  output: { message: snapshot.input.message },
  provenance: { prompt_version: null, model: null, pipeline_version: 'test-1' },
};

it('builds and validates the request using the persisted input and revision references', () => {
  expect(buildOperationRequest(operation, snapshot)).toEqual({ request });
  expect(validate('operation-request', request)).toEqual({ valid: true });
  expect(buildOperationRequest({ ...operation, inputHash: 'invalid' }, snapshot)).toEqual({
    refused: 'request_invalid',
  });
  expect(
    buildOperationRequest(operation, {
      ...snapshot,
      dependsOn: [{ record_type: 'brand', record_id: request.snapshot_id, revision: 0 }],
    }),
  ).toEqual({ refused: 'request_invalid' });
});

it('caps the doubling status schedule at five seconds', () => {
  let delay = INITIAL_STATUS_BACKOFF_MS;
  const observed: number[] = [];
  for (let poll = 0; poll < 8; poll++) {
    observed.push(delay);
    delay = nextStatusBackoff(delay);
  }
  expect(observed).toEqual([250, 500, 1000, 2000, 4000, 5000, 5000, 5000]);
});

describe('AI result validation order', () => {
  const check = (body: unknown) =>
    validateResult(validateResultEnvelope(body), request, aiOperationId);

  it('checks the envelope before identity and preserves the rejected output', () => {
    const output = { echo: 'wrong' };
    expect(check({ ...result, provenance: undefined, operation_id: 'wrong-id', output })).toEqual({
      valid: false,
      code: 'invalid_output',
      details: {
        output,
        errors: [
          { path: '', message: "must have required property 'provenance'", keyword: 'required' },
        ],
      },
    });
  });

  it.each([
    ['operation_id', 'other-operation'],
    ['request_id', '019a8f00-0000-7000-8000-000000000004'],
    // Another brand's result is never stored, even with a valid output.
    ['brand_id', '019a8f00-0000-7000-8000-000000000008'],
    ['snapshot_id', '019a8f00-0000-7000-8000-000000000005'],
    ['input_hash', `sha256:${'b'.repeat(64)}`],
  ])('checks %s identity before the output schema', (field, changed) => {
    expect(check({ ...result, [field]: changed, output: { message: 5 } })).toEqual({
      valid: false,
      code: 'invalid_output',
      details: {
        output: { message: 5 },
        errors: [
          { path: `/${field}`, message: 'must match the submitted operation', keyword: 'identity' },
        ],
      },
    });
  });

  it('checks the output schema before comparing the message', () => {
    expect(check({ ...result, output: { message: 5 } })).toMatchObject({
      valid: false,
      code: 'invalid_output',
      details: { errors: [{ path: '/message', keyword: 'type' }] },
    });
  });

  it('keeps extra JSON keys in the rejected diagnostic output', () => {
    const output: unknown = JSON.parse('{"message":"exact message","__proto__":{"extra":true}}');
    const rejection = check({ ...result, output });
    if (rejection.valid || !('details' in rejection)) {
      throw new Error('Expected the extra key to fail output validation');
    }
    expect(rejection.code).toBe('invalid_output');
    expect(JSON.stringify(rejection.details.output)).toBe(JSON.stringify(output));
  });

  it('requires an exact echo and preserves valid output and nullable provenance', () => {
    const output = { message: `${snapshot.input.message} ` };
    expect(check({ ...result, output })).toEqual({
      valid: false,
      code: 'invalid_content',
      details: {
        output,
        errors: [
          { path: '/message', message: 'must equal the input message', keyword: 'semantic' },
        ],
      },
    });
    expect(check(result)).toEqual({
      valid: true,
      output: result.output,
      provenance: result.provenance,
    });
  });
});

describe('AI service client', () => {
  const client = new AiServiceClient(validEnv);
  const state = {
    schema_version: 2,
    operation_id: aiOperationId,
    request_id: request.request_id,
    state: 'running',
  };

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('calls the four routes with the shared secret, the request body only on submit, and a 10-second timeout', async () => {
    const timeout = jest.spyOn(AbortSignal, 'timeout');
    const fetch = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ ...state, created: true }, { status: 201 }))
      .mockResolvedValueOnce(Response.json(state))
      .mockResolvedValueOnce(Response.json(result))
      .mockResolvedValueOnce(Response.json({ ...state, state: 'cancelled' }));

    await expect(client.submit(request)).resolves.toMatchObject({ operation_id: aiOperationId });
    await expect(client.status(aiOperationId)).resolves.toEqual(state);
    await expect(client.result(aiOperationId)).resolves.toEqual({ valid: true, result });
    await expect(client.cancel(aiOperationId)).resolves.toMatchObject({ state: 'cancelled' });

    const paths = [
      '/v1/operations',
      `/v1/operations/${aiOperationId}`,
      `/v1/operations/${aiOperationId}/result`,
      `/v1/operations/${aiOperationId}/cancel`,
    ];
    expect(fetch).toHaveBeenCalledTimes(paths.length);
    for (const [index, path] of paths.entries()) {
      const call = fetch.mock.calls[index];
      expect(call?.[0]).toEqual(new URL(path, validEnv.AI_SERVICE_URL));
      expect(call?.[1]).toMatchObject({
        method: index === 0 || index === 3 ? 'POST' : 'GET',
        redirect: 'manual',
        headers: { 'x-service-secret': validEnv.AI_SHARED_SECRET },
        body: index === 0 ? JSON.stringify(request) : undefined,
      });
      expect(call?.[1]?.signal).toBeInstanceOf(AbortSignal);
      expect(timeout).toHaveBeenNthCalledWith(index + 1, 10_000);
    }
  });

  it.each([
    ['http://gateway.test/content', 'http://gateway.test/content/v1/operations'],
    ['http://gateway.test/content/', 'http://gateway.test/content/v1/operations'],
    ['http://gateway.test', 'http://gateway.test/v1/operations'],
  ])('keeps the base path of %s', async (base, expected) => {
    const fetch = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ ...state, created: true }, { status: 201 }));
    await new AiServiceClient({ ...validEnv, AI_SERVICE_URL: base }).submit(request);
    expect(fetch.mock.calls[0]?.[0]).toEqual(new URL(expected));
  });

  it.each([
    [503, true],
    [409, false],
  ] as const)(
    'uses the retryable flag for an unrecognized code at HTTP %s',
    async (status, retryable) => {
      jest
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(
          Response.json(
            { code: 'new_service_code', message: 'Do not propagate this message', retryable },
            { status },
          ),
        );
      const response = client.status(aiOperationId);
      await expect(response).rejects.toBeInstanceOf(AiServiceError);
      await expect(response).rejects.toMatchObject({
        code: 'new_service_code',
        status,
        retryable,
        message: 'AI service returned an error',
      });
    },
  );

  it.each([
    new TypeError('network connection failed'),
    new DOMException('timed out', 'TimeoutError'),
  ])('classifies network errors and timeouts as transient (%s)', async (error) => {
    jest.spyOn(globalThis, 'fetch').mockRejectedValue(error);
    await expect(client.submit(request)).rejects.toBeInstanceOf(AiTransportError);
  });

  it.each([
    ['a non-JSON 503', () => new Response('unavailable', { status: 503 })],
    ['a contract-invalid error body', () => Response.json({ code: 'incomplete' }, { status: 400 })],
    ['an invalid successful status', () => Response.json({ ...state, state: 'unsupported' })],
  ] as const)('classifies %s as transient', async (_name, response) => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(response());
    await expect(client.status(aiOperationId)).rejects.toBeInstanceOf(AiTransportError);
  });

  it('returns an invalid result envelope for the worker to diagnose', async () => {
    jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(Response.json({ output: { message: 'rejected' } }));
    await expect(client.result(aiOperationId)).resolves.toMatchObject({
      valid: false,
      code: 'invalid_output',
      details: { output: { message: 'rejected' } },
    });
  });

  it('interrupts an in-flight status request on worker shutdown', async () => {
    const shutdown = new AbortController();
    const reason = new Error('test worker stopping');
    jest.spyOn(globalThis, 'fetch').mockImplementation(
      (_url, options) =>
        new Promise<Response>((_resolve, reject) => {
          options?.signal?.addEventListener(
            'abort',
            () => {
              reject(reason);
            },
            { once: true },
          );
        }),
    );
    const response = client.status(aiOperationId, shutdown.signal);
    const rejected = expect(response).rejects.toBe(reason);
    shutdown.abort(reason);
    await rejected;
  });
});
