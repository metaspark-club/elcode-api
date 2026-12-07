import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { Queue } from 'bullmq';
import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { operationJobId } from '../../src/ai-integration/worker/recovery-policy.js';
import { OutboxRepository } from '../../src/ai-integration/outbox.repository.js';
import { aiOperations, aiProposals, inputSnapshots } from '../../src/db/schema/ai-integration.js';
import { EL_OS_BRAND_ID as brandId } from '../../src/db/seed-data.js';
import { PipelineHarness, poll } from './harness.js';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const db = drizzle(pool);
const outbox = new OutboxRepository(db);
let harness: PipelineHarness;
let queue: Queue;
let env: NodeJS.ProcessEnv;
const body = (mock_scenario?: string) => ({
  type: 'system.echo',
  input: { message: 'Recovery echo', mock_scenario },
});
const read = async (id: string) => {
  const [row] = await db
    .select()
    .from(aiOperations)
    .where(and(eq(aiOperations.brandId, brandId), eq(aiOperations.id, id)));
  if (!row) throw new Error('Missing operation');
  return row;
};
async function succeeded(id: string, attempts: number) {
  await harness.waitForOperation(id, (row) => row.state === 'succeeded', 15_000);
  expect(await read(id)).toMatchObject({ state: 'succeeded', attempts });
  const proposals = await db
    .select()
    .from(aiProposals)
    .where(and(eq(aiProposals.brandId, brandId), eq(aiProposals.operationId, id)));
  expect(proposals).toHaveLength(1);
}

beforeEach(async () => {
  harness = new PipelineHarness();
  env = {
    OPERATION_LEASE_MS: '1000',
    REAPER_INTERVAL_MS: '100',
    OPERATION_DEADLINE_MS: '12000',
    QUEUE_PREFIX: `recovery-${randomUUID()}`,
  };
  queue = new Queue('ai-operations', {
    prefix: env.QUEUE_PREFIX,
    connection: { url: process.env.REDIS_URL },
  });
  await harness.start(env, { MOCK_AI_SUCCESS_DELAY_MS: '1500' });
});
afterEach(async () => {
  try {
    await harness.stop();
  } finally {
    await queue.close();
  }
});
afterAll(() => pool.end());

it('resumes checking after SIGKILL with the same AI operation and a second run', async () => {
  await harness.startWorker(env);
  const id = await harness.create(body());
  const checking = await poll(
    () => read(id),
    (row) => row.step === 'checking',
    8000,
  );
  await harness.killWorker();
  await harness.startWorker(env);
  await succeeded(id, 2);
  expect((await read(id)).aiOperationId).toBe(checking.aiOperationId);
});

it('redispatches a queued operation whose dispatched job is missing from Redis', async () => {
  const id = await harness.create(body());
  const row = await read(id);
  // With the worker stopped, emulate the dispatcher commit, then delete its waiting job.
  // This creates the exact DB/Redis mismatch without racing the consumer.
  const job = await queue.add(
    'run',
    { brandId, operationId: id },
    { jobId: operationJobId(id, row.attempts) },
  );
  const [event] = await outbox.listForOperation(brandId, id);
  if (!event) throw new Error('Missing outbox event');
  await outbox.transition(brandId, event.id, 'pending', 'dispatched');
  await job.remove();
  await sleep(1100);
  await harness.startWorker(env);
  await succeeded(id, 1);
  const events = await outbox.listForOperation(brandId, id);
  expect(events).toHaveLength(2);
});

it('recovers an unknown submit outcome using one request and one attempt', async () => {
  await harness.startWorker(env);
  const id = await harness.create(body('submit_timeout'));
  await succeeded(id, 1);
  const operation = await read(id);
  const [snapshot] = await db
    .select()
    .from(inputSnapshots)
    .where(and(eq(inputSnapshots.brandId, brandId), eq(inputSnapshots.id, operation.snapshotId)));
  if (!snapshot) throw new Error('Missing snapshot');
  const replay = await harness.mockRequest('', {
    method: 'POST',
    body: JSON.stringify({
      schema_version: 2,
      brand_id: brandId,
      operation_type: operation.type,
      request_id: operation.requestId,
      snapshot_id: snapshot.id,
      input_hash: `sha256:${operation.inputHash}`,
      depends_on: snapshot.dependsOn,
      input: snapshot.input,
    }),
  });
  expect(replay.status).toBe(200);
  expect(await replay.json()).toMatchObject({
    created: false,
    operation_id: operation.aiOperationId,
  });
});

it('requeues a transient 503 and succeeds on the second run', async () => {
  await harness.startWorker(env);
  const id = await harness.create(body('transient_error'));
  await succeeded(id, 2);
});

it('retries transport failures in the same run while the AI service is down', async () => {
  // This mock has no operations yet; restart on the same port preserves the API's URL.
  await harness.stopMock();
  await harness.startWorker(env);
  const id = await harness.create(body());
  await poll(
    () => read(id),
    (row) => row.state === 'running',
    8000,
  );
  await sleep(3200); // Initial call and retries at 1 s and 3 s all find the service down.
  expect(await read(id)).toMatchObject({ state: 'running', attempts: 1, aiOperationId: null });
  await harness.startMock();
  await succeeded(id, 1);
  // Transport retries back off 1, 2, 4, 8 s (calls at about 1, 3, 7 and 15 s). A mock that is
  // ready just after the 7 s call is reached at 15 s, so this test takes about 14 s or about 25 s,
  // too close to the 30 s default on a loaded machine (FIX-10).
}, 60_000);

it('fails a slow operation with a plain timeout reason and cancels it at the AI service', async () => {
  // The API owns deadline_at, so restart this empty harness with the shorter deadline.
  await harness.stop();
  harness = new PipelineHarness();
  await harness.start({ ...env, OPERATION_DEADLINE_MS: '1500' });
  await harness.startWorker(env);
  const id = await harness.create(body('slow'));
  const response = await harness.waitForOperation(id, (row) => row.state === 'failed');
  expect(response.failure).toEqual({
    code: 'timeout',
    reason: 'The AI service did not finish in time.',
  });
  expect(JSON.stringify(response)).not.toMatch(/stack|Mock|Error:/);
  const operation = await read(id);
  expect(operation.aiOperationId).not.toBeNull();
  await poll(
    async () => {
      const status = await harness.mockRequest(`/${operation.aiOperationId ?? ''}`);
      const response: unknown = await status.json();
      return response;
    },
    (status) =>
      typeof status === 'object' &&
      status !== null &&
      'state' in status &&
      status.state === 'cancelled',
    3000,
  );
});

it('accepts once when the same operation is delivered under two job IDs', async () => {
  await harness.startWorker(env);
  const id = await harness.create(body());
  await poll(
    () => read(id),
    (row) => row.step === 'checking',
    8000,
  );
  // The normal job is already active; a second consumer receives this identical IDs-only payload.
  const duplicate = await queue.add(
    'run',
    { brandId, operationId: id },
    { jobId: `${operationJobId(id, 0)}-duplicate` },
  );
  await poll(
    () => duplicate.getState(),
    (state) => state === 'completed',
    8000,
  );
  await succeeded(id, 1);
});
