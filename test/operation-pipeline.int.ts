import { visualDraftResults } from './design-fixtures.js';
import { freshnessChecker, operationHandlers } from './operation-handlers.js';
import { WorkspaceSettingsRepository } from '../src/db/workspace-settings.repository.js';
import { parseConfig } from '../src/config/config.js';
import { validEnv } from './fixtures.js';
import { followUpGeneration } from './follow-up-generation.js';
import { operationJobId } from '../src/ai-integration/worker/recovery-policy.js';
import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { AiOperationsRepository } from '../src/ai-integration/ai-operations.repository.js';
import { AiOperationsService } from '../src/ai-integration/ai-operations.service.js';
import { EmbeddingsRepository } from '../src/retrieval/embeddings.repository.js';
import { ContextRepository } from '../src/context/context.repository.js';
import type { Dependency } from '../src/ai-integration/input-hash.js';
import { InputSnapshotsRepository } from '../src/ai-integration/input-snapshots.repository.js';
import { OperationDiagnosticsRepository } from '../src/ai-integration/operation-diagnostics.repository.js';
import { OutboxRepository } from '../src/ai-integration/outbox.repository.js';
import { ProposalsRepository } from '../src/ai-integration/proposals.repository.js';
import { StrategyAiResultsService } from '../src/strategy/strategy-ai-results.service.js';
import { StrategyAiRepository } from '../src/strategy/strategy-ai.repository.js';
import { StrategyAnswersRepository } from '../src/strategy/strategy-answers.repository.js';
import { StrategyEvidenceRepository } from '../src/strategy/strategy-evidence.repository.js';
import { OperationResultsService } from '../src/ai-integration/worker/operation-results.service.js';
import { OutboxDispatcher } from '../src/ai-integration/worker/outbox-dispatcher.js';
import type { DispatchQueue } from '../src/ai-integration/worker/outbox-dispatcher.js';
import { InvalidStateTransitionError } from '../src/common/errors/persistence.errors.js';
import { BrandsRepository } from '../src/db/brands.repository.js';
import { aiOperationDiagnostics, outboxEvents } from '../src/db/schema/ai-integration.js';
import { brands } from '../src/db/schema/brands.js';
import { EL_OS_BRAND_ID as brandA } from '../src/db/seed-data.js';
import { IngestionRepository } from '../src/ingestion/ingestion.repository.js';
import { ConflictsRepository } from '../src/knowledge/conflicts.repository.js';
import { ConflictsService } from '../src/knowledge/conflicts.service.js';
import { IngestionProgressService } from '../src/ingestion/ingestion-progress.service.js';

const { jest } = import.meta;
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const db = drizzle(pool);
const brandsRepository = new BrandsRepository(db);
const operations = new AiOperationsRepository(db, parseConfig(validEnv));
const outbox = new OutboxRepository(db);
const proposals = new ProposalsRepository(db);
const diagnostics = new OperationDiagnosticsRepository();
const creator = new AiOperationsService(db, new InputSnapshotsRepository(db), operations, outbox);
const ingestion = new IngestionRepository(db);
const handlers = operationHandlers(parseConfig(validEnv), {
  ingestion: ingestion,
  progress: new IngestionProgressService(ingestion, creator, diagnostics, parseConfig(validEnv)),
  conflicts: new ConflictsService(
    db,
    parseConfig(validEnv),
    brandsRepository,
    new ConflictsRepository(db),
    creator,
  ),
  followUps: followUpGeneration(db, parseConfig(validEnv), creator, ingestion),
  strategy: new StrategyAiResultsService(
    brandsRepository,
    new StrategyAnswersRepository(db),
    new StrategyAiRepository(db),
    new StrategyEvidenceRepository(db, new WorkspaceSettingsRepository(db)),
  ),
  visuals: visualDraftResults(db),
  context: new ContextRepository(db),
  embeddings: new EmbeddingsRepository(db),
});
const results = new OperationResultsService(
  db,
  operations,
  proposals,
  diagnostics,
  freshnessChecker(
    brandsRepository,
    ingestion,
    new ConflictsRepository(db),
    new ContextRepository(db),
  ),
  handlers,
);

const brandB = randomUUID();
const message = 'pipeline integration';
const accepted = {
  output: { message },
  provenance: { prompt_version: null, model: 'mock-ai', pipeline_version: 'test-1' },
};

function create(brandId: string, dependsOn: Dependency[] = []) {
  return creator.create(brandId, {
    type: 'system.echo',
    requestId: randomUUID(),
    input: { message },
    dependsOn,
    deadlineAt: new Date(Date.now() + 600_000),
  });
}

beforeAll(async () => {
  await brandsRepository.insert(brandB, {
    slug: 'pipeline-int-other-brand',
    name: 'Pipeline integration brand',
  });
});
afterAll(() => pool.end());

it('claims pending rows in dispatch order and skips rows another transaction still holds', async () => {
  await db.transaction(async (existing) => {
    // Other suites share the temporary database. Lock their pending rows for this test.
    await outbox.claimPending(2_147_483_647, existing);
    const first = await create(brandA);
    const second = await create(brandB);
    await db.transaction(async (txA) => {
      const claimedA = await outbox.claimPending(1, txA);
      expect(claimedA).toMatchObject([{ operationId: first.operation.id, brandId: brandA }]);
      await db.transaction(async (txB) => {
        await txB.execute(sql`set local lock_timeout = '1s'`);
        const claimedB = await outbox.claimPending(1, txB);
        expect(claimedB).toMatchObject([{ operationId: second.operation.id, brandId: brandB }]);
        expect(claimedB[0]?.id).not.toBe(claimedA[0]?.id);
      });
    });
  });
});

it('dispatches a cancelled row without adding a job and queues only identifiers for a queued row', async () => {
  await db.transaction(async (existing) => {
    await outbox.claimPending(2_147_483_647, existing);
    const cancelled = (await create(brandA)).operation;
    const queued = (await create(brandB)).operation;
    await operations.transition(brandA, cancelled.id, 'queued', 'cancelled');
    const queue = {
      add: jest
        .fn<ReturnType<DispatchQueue['add']>, Parameters<DispatchQueue['add']>>()
        .mockResolvedValue(undefined),
    };
    const logger = { info: jest.fn(), error: jest.fn() };
    const dispatcher = new OutboxDispatcher(db, outbox, operations, queue, logger);
    await dispatcher.dispatchBatch();
    expect(logger.error).not.toHaveBeenCalled();
    expect(queue.add).toHaveBeenCalledTimes(1);
    expect(queue.add).toHaveBeenCalledWith(
      'run',
      { brandId: brandB, operationId: queued.id },
      {
        jobId: operationJobId(queued.id, queued.attempts),
        delay: 0,
        attempts: 1,
        removeOnComplete: { age: 86_400 },
        removeOnFail: { age: 86_400 },
      },
    );
    expect(await outbox.listForOperation(brandA, cancelled.id)).toMatchObject([
      { state: 'dispatched' },
    ]);
    expect(await outbox.listForOperation(brandB, queued.id)).toMatchObject([
      { state: 'dispatched' },
    ]);
    expect(await operations.getById(brandA, cancelled.id)).toMatchObject({
      state: 'cancelled',
      attempts: 0,
    });
  });
});

it('commits the other dispatches when a row in the middle of the batch fails', async () => {
  await db.transaction(async (existing) => {
    await outbox.claimPending(2_147_483_647, existing);
    const first = (await create(brandA)).operation;
    const failing = (await create(brandB)).operation;
    const last = (await create(brandA)).operation;
    const add = jest.fn<ReturnType<DispatchQueue['add']>, Parameters<DispatchQueue['add']>>(
      (_name, { operationId }) =>
        operationId === failing.id
          ? Promise.reject(new Error('injected queue failure'))
          : Promise.resolve(undefined),
    );
    const logger = { info: jest.fn(), error: jest.fn() };
    await new OutboxDispatcher(db, outbox, operations, { add }, logger).dispatchBatch();
    expect(add.mock.calls.map(([, job]) => job.operationId)).toEqual([
      first.id,
      failing.id,
      last.id,
    ]);
    expect(await outbox.listForOperation(brandA, first.id)).toMatchObject([
      { state: 'dispatched' },
    ]);
    const [row] = await outbox.listForOperation(brandB, failing.id);
    expect(row).toMatchObject({ state: 'pending', attempts: 1 });
    expect(await outbox.listForOperation(brandA, last.id)).toMatchObject([{ state: 'dispatched' }]);
    expect(logger.error).toHaveBeenCalledWith(
      {
        brand_id: brandB,
        operation_id: failing.id,
        request_id: failing.requestId,
        attempt: 1,
        next_attempt_at: row?.nextAttemptAt?.toISOString(),
        error_name: 'Error',
        error_code: undefined,
      },
      'Outbox dispatch failed',
    );
  });
});

it('backs off a failed enqueue in the database and dispatches it once it is due', async () => {
  await db.transaction(async (existing) => {
    await outbox.claimPending(2_147_483_647, existing);
    const operation = (await create(brandA)).operation;
    const add = jest
      .fn<ReturnType<DispatchQueue['add']>, Parameters<DispatchQueue['add']>>()
      .mockRejectedValueOnce(new Error('injected queue failure'))
      .mockResolvedValue(undefined);
    const logger = { info: jest.fn(), error: jest.fn() };
    const dispatcher = new OutboxDispatcher(db, outbox, operations, { add }, logger);
    const before = Date.now();
    await dispatcher.dispatchBatch();
    const [failed] = await outbox.listForOperation(brandA, operation.id);
    expect(failed).toMatchObject({ state: 'pending', attempts: 1 });
    expect(failed?.nextAttemptAt?.getTime()).toBeGreaterThanOrEqual(before + 1000);
    // Not due yet: the row is not claimed again.
    await dispatcher.dispatchBatch();
    expect(add).toHaveBeenCalledTimes(1);
    await db
      .update(outboxEvents)
      .set({ nextAttemptAt: new Date(Date.now() - 1) })
      .where(eq(outboxEvents.operationId, operation.id));
    await dispatcher.dispatchBatch();
    expect(add).toHaveBeenCalledTimes(2);
    expect(await outbox.listForOperation(brandA, operation.id)).toMatchObject([
      { state: 'dispatched', attempts: 1 },
    ]);
  });
});

it('dispatches a due row without queueing once its operation has failed at the deadline', async () => {
  await db.transaction(async (existing) => {
    await outbox.claimPending(2_147_483_647, existing);
    const operation = (await create(brandA)).operation;
    await operations.transition(brandA, operation.id, 'queued', 'failed', {
      failureCode: 'timeout',
      failureReason: 'The AI service did not finish in time.',
    });
    await db
      .update(outboxEvents)
      .set({ attempts: 7, nextAttemptAt: new Date(Date.now() - 1) })
      .where(eq(outboxEvents.operationId, operation.id));
    const add = jest.fn<ReturnType<DispatchQueue['add']>, Parameters<DispatchQueue['add']>>();
    await new OutboxDispatcher(
      db,
      outbox,
      operations,
      { add },
      { info: jest.fn(), error: jest.fn() },
    ).dispatchBatch();
    expect(add).not.toHaveBeenCalled();
    expect(await outbox.listForOperation(brandA, operation.id)).toMatchObject([
      { state: 'dispatched' },
    ]);
  });
});

it('accepts a fresh result atomically and preserves nullable provenance', async () => {
  const dependsOn = [{ record_type: 'brand', record_id: brandA, revision: 1 }];
  let { operation } = await create(brandA, dependsOn);
  operation = await operations.transition(brandA, operation.id, 'queued', 'running');
  await results.accept(operation, dependsOn, accepted);
  expect(await operations.getById(brandA, operation.id)).toMatchObject({ state: 'succeeded' });
  expect(await proposals.listForOperation(brandA, operation.id)).toMatchObject([
    {
      state: 'available',
      output: { message },
      provenance: { promptVersion: null, modelVersion: 'mock-ai', pipelineVersion: 'test-1' },
    },
  ]);
});

it('succeeds with a stale proposal after a brand revision moves', async () => {
  const dependsOn = [{ record_type: 'brand', record_id: brandB, revision: 1 }];
  let { operation } = await create(brandB, dependsOn);
  operation = await operations.transition(brandB, operation.id, 'queued', 'running');
  await db.update(brands).set({ revision: 2 }).where(eq(brands.id, brandB));
  await results.accept(operation, dependsOn, accepted);
  expect(await operations.getById(brandB, operation.id)).toMatchObject({ state: 'succeeded' });
  expect(await proposals.listForOperation(brandB, operation.id)).toMatchObject([
    { state: 'stale', output: { message } },
  ]);
});

it.each([
  { record_type: 'unknown_record', record_id: brandA, revision: 1 },
  { record_type: 'brand', record_id: brandB, revision: 2 },
])('treats an unresolved dependency as stale (%p)', async (dependency) => {
  let { operation } = await create(brandA, [dependency]);
  operation = await operations.transition(brandA, operation.id, 'queued', 'running');
  await results.accept(operation, [dependency], accepted);
  expect(await operations.getById(brandA, operation.id)).toMatchObject({ state: 'succeeded' });
  expect(await proposals.listForOperation(brandA, operation.id)).toMatchObject([
    { state: 'stale' },
  ]);
});

it('stores no proposal when acceptance finds the operation cancelled', async () => {
  let { operation } = await create(brandA);
  operation = await operations.transition(brandA, operation.id, 'queued', 'running');
  await operations.saveRunningStep(brandA, operation.id, { step: 'accepting' });
  await operations.transition(brandA, operation.id, 'running', 'cancelled');
  await results.accept(operation, [], accepted);
  expect(await operations.getById(brandA, operation.id)).toMatchObject({ state: 'cancelled' });
  expect(await proposals.listForOperation(brandA, operation.id)).toEqual([]);
});

it('commits a failure and its diagnostic together and rejects a cross-brand diagnostic insert', async () => {
  let { operation } = await create(brandA);
  operation = await operations.transition(brandA, operation.id, 'queued', 'running');
  const detail = { code: 'permanent_service_error', retryable: false };
  await results.fail(operation, { code: 'ai_failed', details: detail });
  expect(await operations.getById(brandA, operation.id)).toMatchObject({
    state: 'failed',
    failureCode: 'ai_failed',
  });
  expect(await proposals.listForOperation(brandA, operation.id)).toEqual([]);
  expect(
    await db
      .select()
      .from(aiOperationDiagnostics)
      .where(
        and(
          eq(aiOperationDiagnostics.brandId, brandA),
          eq(aiOperationDiagnostics.operationId, operation.id),
        ),
      ),
  ).toMatchObject([{ kind: 'ai_failed', details: detail }]);
  await expect(
    db.transaction((tx) =>
      diagnostics.insert(
        brandB,
        {
          kind: 'ai_failed',
          details: detail,
          operationId: operation.id,
        },
        tx,
      ),
    ),
  ).rejects.toThrow();
});

it('stores a refused request as an invalid_request diagnostic holding only the reason', async () => {
  let { operation } = await create(brandA);
  operation = await operations.transition(brandA, operation.id, 'queued', 'running');
  await results.fail(operation, { code: 'internal', refused: 'source_pin_count' });
  expect(await operations.getById(brandA, operation.id)).toMatchObject({
    state: 'failed',
    failureCode: 'internal',
  });
  expect(await diagnostics.listForOperation(brandA, operation.id, db)).toMatchObject([
    { kind: 'invalid_request', details: { reason: 'source_pin_count' } },
  ]);
});

it('scopes row locks, revision reads and saved progress to the operation brand', async () => {
  let { operation } = await create(brandA);
  operation = await operations.transition(brandA, operation.id, 'queued', 'running');
  await db.transaction(async (tx) => {
    expect(await operations.getForUpdate(brandB, operation.id, tx)).toBeUndefined();
    expect(await operations.getForUpdate(brandA, operation.id, tx)).toMatchObject({
      id: operation.id,
    });
    expect(await brandsRepository.getRevisionForShare(brandB, brandA, tx)).toBeUndefined();
    expect(await brandsRepository.getRevisionForShare(brandA, brandA, tx)).toBe(1);
  });
  await expect(
    operations.saveRunningStep(brandB, operation.id, { step: 'submitted', aiOperationId: 'bad' }),
  ).rejects.toThrow(InvalidStateTransitionError);
  expect(await operations.getById(brandA, operation.id)).toMatchObject({
    step: null,
    aiOperationId: null,
  });
  expect(
    await operations.saveRunningStep(brandA, operation.id, {
      step: 'submitted',
      aiOperationId: 'ai-id',
    }),
  ).toMatchObject({ step: 'submitted', aiOperationId: 'ai-id' });
  expect(
    await operations.saveRunningStep(brandA, operation.id, { step: 'checking' }),
  ).toMatchObject({ step: 'checking', aiOperationId: 'ai-id' });
  await operations.transition(brandA, operation.id, 'running', 'cancelled');
  await expect(
    operations.saveRunningStep(brandA, operation.id, { step: 'accepting' }),
  ).rejects.toThrow(InvalidStateTransitionError);
});
