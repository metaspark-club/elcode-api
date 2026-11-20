import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import type { SystemEchoInput } from '@elcode-org/contracts';
import {
  aiOperationDiagnostics,
  aiOperations,
  aiProposals,
} from '../../src/db/schema/ai-integration.js';
import { brands } from '../../src/db/schema/brands.js';
import { EL_OS_BRAND_ID as brandId } from '../../src/db/seed-data.js';
import { PipelineHarness, poll } from './harness.js';

const harness = new PipelineHarness();
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const db = drizzle(pool);
const brandB = randomUUID();
const message = 'An exact echo, please.';
const requestBody = (mock_scenario?: SystemEchoInput['mock_scenario']) => ({
  type: 'system.echo',
  input: { message, mock_scenario },
});

const readOperation = async (id: string) => {
  const [operation] = await db
    .select()
    .from(aiOperations)
    .where(and(eq(aiOperations.brandId, brandId), eq(aiOperations.id, id)));
  return operation;
};
const proposals = (id: string) =>
  db
    .select()
    .from(aiProposals)
    .where(and(eq(aiProposals.brandId, brandId), eq(aiProposals.operationId, id)));
const diagnostics = (id: string) =>
  db
    .select()
    .from(aiOperationDiagnostics)
    .where(
      and(eq(aiOperationDiagnostics.brandId, brandId), eq(aiOperationDiagnostics.operationId, id)),
    );

beforeAll(async () => {
  await db.insert(brands).values({ id: brandB, slug: 'e2e-other', name: 'Other brand' });
  await harness.start();
});

afterAll(async () => {
  try {
    await harness.stop();
  } finally {
    await pool.end();
  }
});

it('cancels a queued operation with no dispatcher running and leaves repeated cancellation unchanged', async () => {
  // The worker starts only after this test, so cancellation cannot lose a race to dispatch.
  const id = await harness.create(requestBody());
  const first = await harness.request(`/${id}/cancel`, { method: 'POST' });
  expect(first.status).toBe(200);
  const body: unknown = await first.json();
  expect(body).toMatchObject({ id, state: 'cancelled', proposal: null, failure: null });
  const repeated = await harness.request(`/${id}/cancel`, { method: 'POST' });
  expect(repeated.status).toBe(200);
  expect(await repeated.json()).toEqual(body);
  expect(await readOperation(id)).toMatchObject({
    state: 'cancelled',
    attempts: 0,
    aiOperationId: null,
  });
  expect(await proposals(id)).toEqual([]);
});

describe('with the worker running', () => {
  beforeAll(() => harness.startWorker());

  it('succeeds with an available proposal giving the exact echo and provenance', async () => {
    const id = await harness.create(requestBody());
    const body = await harness.waitForOperation(id, (operation) => operation.state === 'succeeded');
    expect(body).toMatchObject({
      failure: null,
      proposal: {
        state: 'available',
        output: { message },
        provenance: { prompt_version: null, model: 'mock-ai', pipeline_version: 'mock-0.1.0' },
      },
    });
    expect(body.finished_at).not.toBeNull();
    const cancel = await harness.request(`/${id}/cancel`, { method: 'POST' });
    expect(cancel.status).toBe(409);
    expect(await cancel.json()).toMatchObject({ error: { code: 'OPERATION_FINISHED' } });
  });

  it('exposes a plain permanent failure and stores a diagnostic without the AI message', async () => {
    const id = await harness.create(requestBody('permanent_failure'));
    const body = await harness.waitForOperation(id, (operation) => operation.state === 'failed');
    expect(body).toMatchObject({
      failure: { code: 'ai_failed', reason: 'The AI service could not complete this request.' },
      proposal: null,
    });
    expect(JSON.stringify(body)).not.toMatch(/stack|Mock permanent failure/i);
    expect(await diagnostics(id)).toMatchObject([
      { kind: 'ai_failed', details: { code: 'mock_permanent_failure', retryable: false } },
    ]);
    expect(await proposals(id)).toEqual([]);
  });

  it.each([
    ['invalid_output', 'invalid_output', { echo: message }],
    ['fabricated_content', 'invalid_content', { message: 'Mock invented claim.' }],
  ] as const)('records %s as %s without a proposal', async (scenario, code, output) => {
    const id = await harness.create(requestBody(scenario));
    const body = await harness.waitForOperation(id, (operation) => operation.state === 'failed');
    expect(body).toMatchObject({
      failure: { code, reason: 'The AI service returned a result that failed validation.' },
      proposal: null,
    });
    expect(await proposals(id)).toEqual([]);
    const [diagnostic] = await diagnostics(id);
    expect(diagnostic).toMatchObject({ kind: code, details: { output } });
    expect(diagnostic?.details).toHaveProperty('errors.0.keyword');
  });

  it('stores a stale proposal after the brand revision moves and rejects an out-of-date create', async () => {
    await harness.stopWorker();
    const id = await harness.create({ ...requestBody(), expected_revision: 1 });
    await db.transaction(async (tx) => {
      // Create commits first. The worker starts with this lock held, so acceptance
      // must wait for the brand edit to commit.
      await tx.select().from(brands).where(eq(brands.id, brandId)).for('no key update');
      await harness.startWorker();
      await poll(
        () => readOperation(id),
        (operation) => operation?.state === 'running' && operation.step !== null,
        8_000,
      );
      await tx.update(brands).set({ revision: 2 }).where(eq(brands.id, brandId));
    });
    const result = await harness.waitForOperation(
      id,
      (operation) => operation.state === 'succeeded',
    );
    expect(result.proposal).toMatchObject({ state: 'stale', output: { message } });
    const outdated = await harness.submit({ ...requestBody(), expected_revision: 1 });
    expect(outdated.status).toBe(409);
    expect(await outdated.json()).toMatchObject({ error: { code: 'REVISION_CONFLICT' } });
  });

  it('stops a running operation and never stores a proposal', async () => {
    const id = await harness.create(requestBody('slow'));
    await poll(
      () => readOperation(id),
      (operation) => operation?.step === 'checking',
      8_000,
    );
    const response = await harness.request(`/${id}/cancel`, { method: 'POST' });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ id, state: 'cancelled', proposal: null });
    await sleep(1_750);
    expect(await readOperation(id)).toMatchObject({ state: 'cancelled' });
    expect(await proposals(id)).toEqual([]);
  });

  it('returns 404 to GET and cancel under another existing brand', async () => {
    const id = await harness.create(requestBody());
    for (const [path, method] of [
      [`/${id}`, 'GET'],
      [`/${id}/cancel`, 'POST'],
    ]) {
      const response = await harness.request(path, { method }, brandB);
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({ error: { code: 'NOT_FOUND' } });
    }
  });

  it('reuses an operation ID for identical input and rejects conflicting input', async () => {
    const body = { ...requestBody(), request_id: randomUUID() };
    const id = await harness.create(body);
    expect(await harness.create(body)).toBe(id);
    const conflicting = await harness.submit({ ...body, input: { message: 'Different' } });
    expect(conflicting.status).toBe(409);
    expect(await conflicting.json()).toMatchObject({ error: { code: 'IDEMPOTENCY_CONFLICT' } });
  });

  it('replays an identical request after its brand revision moves and still rejects a different payload', async () => {
    const body = { ...requestBody(), request_id: randomUUID(), expected_revision: 1 };
    const id = await harness.create(body, brandB);
    await db.update(brands).set({ revision: 2 }).where(eq(brands.id, brandB));
    expect(await harness.create(body, brandB)).toBe(id);
    const conflict = await harness.submit({ ...body, input: { message: 'Changed' } }, brandB);
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ error: { code: 'IDEMPOTENCY_CONFLICT' } });
  });

  it('shuts down during a slow AI check and leaves the operation ready for recovery', async () => {
    const id = await harness.create(requestBody('slow'));
    await poll(
      () => readOperation(id),
      (operation) => operation?.state === 'running' && operation.step === 'checking',
      8_000,
    );
    const stoppingAt = performance.now();
    expect(await harness.stopWorker()).toEqual({ code: 0, signal: null });
    expect(performance.now() - stoppingAt).toBeLessThan(3_000);
    expect(await readOperation(id)).toMatchObject({
      state: 'running',
      step: 'checking',
      attempts: 1,
      failureCode: null,
      finishedAt: null,
    });
    expect(await proposals(id)).toEqual([]);
  });
});
