import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { EL_OS_BRAND_ID } from '../../src/db/seed-data.js';

const operationResponse = z.strictObject({
  id: z.uuid(),
  type: z.literal('system.echo'),
  state: z.enum(['queued', 'running', 'succeeded', 'failed', 'cancelled']),
  failure: z.strictObject({ code: z.string(), reason: z.string() }).nullable(),
  proposal: z
    .strictObject({
      id: z.uuid(),
      state: z.string(),
      output: z.unknown(),
      provenance: z.strictObject({
        prompt_version: z.string().nullable(),
        model: z.string().nullable(),
        pipeline_version: z.string(),
      }),
    })
    .nullable(),
  created_at: z.iso.datetime(),
  updated_at: z.iso.datetime(),
  finished_at: z.iso.datetime().nullable(),
});
type OperationResponse = z.infer<typeof operationResponse>;

export async function poll<T>(
  read: () => Promise<T>,
  matches: (value: T) => boolean,
  timeout: number,
  intervalMs = 25,
) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await read();
    if (matches(value)) return value;
    await sleep(intervalMs);
  }
  throw new Error(`Condition did not become true within ${String(timeout)} ms`);
}

async function freePort(): Promise<number> {
  const server = createServer();
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close((error) => {
        if (error) reject(error);
        else if (address && typeof address !== 'string') resolve(address.port);
        else reject(new Error('Could not reserve a TCP port'));
      });
    });
  });
}

function startChild(entry: string, env: NodeJS.ProcessEnv) {
  // Windows terminates processes on SIGTERM. IPC lets the child exercise its shutdown hooks.
  const windows = process.platform === 'win32';
  const child: ChildProcess = spawn(
    process.execPath,
    windows
      ? [
          '--input-type=module',
          '-e',
          `process.on('message', () => { process.emit('SIGTERM', 'SIGTERM'); process.disconnect(); }); await import('./dist/${entry}.js');`,
        ]
      : [`dist/${entry}.js`],
    {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe', ...(windows ? ['ipc' as const] : [])],
    },
  );
  let finished = false;
  let output = '';
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    child.once('close', (code, signal) => {
      finished = true;
      resolve({ code, signal });
    });
    child.once('error', (error) => {
      output += `Child process error: ${error.name}\n`;
    });
  });
  for (const stream of [child.stdout, child.stderr]) {
    stream?.setEncoding('utf8').on('data', (chunk: string) => {
      output = (output + chunk).slice(-8_000);
    });
  }
  return {
    async ready(probe: () => Promise<boolean>) {
      try {
        await poll(
          async () => {
            if (finished) throw new Error('Child exited');
            return probe();
          },
          Boolean,
          10_000,
        );
      } catch (error) {
        throw new Error(`${entry} did not start. Recent logs:\n${output}`, { cause: error });
      }
    },
    startedWorker: () => Promise.resolve(output.includes('Worker started')),
    /** The child's most recent output. */
    logs: () => output,
    async kill() {
      if (!finished) child.kill('SIGKILL');
      return exited;
    },
    async stop() {
      if (!finished && child.exitCode === null && child.signalCode === null) {
        const timer = setTimeout(() => child.kill('SIGKILL'), 8_000);
        try {
          if (windows && child.connected)
            child.send('stop', (error) => {
              if (error) child.kill('SIGKILL');
            });
          else child.kill('SIGTERM');
          await exited;
        } finally {
          clearTimeout(timer);
        }
      }
      return exited;
    },
  };
}

export class PipelineHarness {
  private api?: ReturnType<typeof startChild>;
  private mock?: ReturnType<typeof startChild>;
  private worker?: ReturnType<typeof startChild>;
  private apiUrl = '';
  private mockUrl = '';
  private mockPort?: number;
  private mockEnv: NodeJS.ProcessEnv = {};

  async start(
    env: NodeJS.ProcessEnv = {},
    mockEnv: NodeJS.ProcessEnv = {},
    externalAiUrl?: string,
  ) {
    this.mockEnv = mockEnv;
    if (externalAiUrl) this.mockUrl = externalAiUrl;
    else await this.startMock();
    const apiPort = await freePort();
    this.apiUrl = `http://127.0.0.1:${String(apiPort)}`;
    this.api = startChild('main', { ...env, PORT: String(apiPort), AI_SERVICE_URL: this.mockUrl });
    await this.api.ready(async () => {
      const response = await fetch(`${this.apiUrl}/health/live`, {
        signal: AbortSignal.timeout(500),
      }).catch(() => undefined);
      return response?.ok === true;
    });
    const readiness = await fetch(`${this.apiUrl}/health/ready`, {
      signal: AbortSignal.timeout(6_000),
    });
    if (!readiness.ok)
      throw new Error(`API dependencies are unavailable (${String(readiness.status)})`);
  }

  async startMock(env: NodeJS.ProcessEnv = {}) {
    if (this.mock) throw new Error('The test mock is already running');
    this.mockPort ??= await freePort();
    this.mockUrl = `http://127.0.0.1:${String(this.mockPort)}`;
    this.mock = startChild('mock-ai/main', {
      MOCK_AI_SUCCESS_DELAY_MS: '300',
      MOCK_AI_SLOW_DELAY_MS: '600000',
      ...this.mockEnv,
      ...env,
      MOCK_AI_PORT: String(this.mockPort),
    });
    await this.mock.ready(async () => {
      // An unauthenticated request proves the listener and auth middleware are ready.
      const response = await fetch(`${this.mockUrl}/v1/operations/readiness`, {
        signal: AbortSignal.timeout(500),
      }).catch(() => undefined);
      return response?.status === 401;
    });
  }

  async stopMock(kill = false) {
    const exited = await (kill ? this.mock?.kill() : this.mock?.stop());
    this.mock = undefined;
    return exited;
  }

  async startWorker(env: NodeJS.ProcessEnv = {}) {
    if (this.worker) throw new Error('The test worker is already running');
    this.worker = startChild('worker', { ...env, AI_SERVICE_URL: this.mockUrl, LOG_LEVEL: 'info' });
    await this.worker.ready(this.worker.startedWorker);
  }

  /** The running worker's most recent log output. */
  workerLogs() {
    return this.worker?.logs() ?? '';
  }

  async stopWorker() {
    const exited = await this.worker?.stop();
    this.worker = undefined;
    return exited;
  }

  async killWorker() {
    const exited = await this.worker?.kill();
    this.worker = undefined;
    return exited;
  }

  mockRequest(path: string, init?: RequestInit) {
    const headers = new Headers(init?.headers);
    headers.set('content-type', 'application/json');
    headers.set('x-service-secret', process.env.AI_SHARED_SECRET ?? '');
    return fetch(`${this.mockUrl}/v1/operations${path}`, {
      ...init,
      headers,
      signal: AbortSignal.timeout(3000),
    });
  }

  async stop() {
    try {
      await this.stopWorker();
    } finally {
      await Promise.all([this.api?.stop(), this.mock?.stop()]);
    }
  }

  apiRequest(path: string, init?: RequestInit) {
    return fetch(`${this.apiUrl}${path}`, {
      ...init,
      signal: AbortSignal.timeout(3_000),
    });
  }

  requestBrand(brandId: string, path: string, init?: RequestInit) {
    return this.apiRequest(`/brands/${brandId}${path}`, init);
  }

  request(path = '', init?: RequestInit, brandId = EL_OS_BRAND_ID) {
    return this.requestBrand(brandId, `/operations${path}`, init);
  }

  submit(body: unknown, brandId = EL_OS_BRAND_ID) {
    return this.request(
      '',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
      brandId,
    );
  }

  async create(body: unknown, brandId = EL_OS_BRAND_ID) {
    const response = await this.submit(body, brandId);
    expect(response.status).toBe(202);
    return z.strictObject({ operation_id: z.uuid() }).parse(await response.json()).operation_id;
  }

  async waitForOperation(
    id: string,
    predicate: (operation: OperationResponse) => boolean,
    timeout = 8_000,
  ) {
    return poll(
      async () => {
        const response = await this.request(`/${id}`);
        expect(response.status).toBe(200);
        return operationResponse.parse(await response.json());
      },
      predicate,
      timeout,
    );
  }
}
