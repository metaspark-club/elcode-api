import { visualDraftResults } from './design-fixtures.js';
import { freshnessChecker, operationHandlers } from './operation-handlers.js';
import { WorkspaceSettingsRepository } from '../src/db/workspace-settings.repository.js';
import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { AiOperationsRepository } from '../src/ai-integration/ai-operations.repository.js';
import { AiOperationsService } from '../src/ai-integration/ai-operations.service.js';
import { InputSnapshotsRepository } from '../src/ai-integration/input-snapshots.repository.js';
import { OutboxRepository } from '../src/ai-integration/outbox.repository.js';
import { ProposalsRepository } from '../src/ai-integration/proposals.repository.js';
import { OperationDiagnosticsRepository } from '../src/ai-integration/operation-diagnostics.repository.js';
import { EmbeddingsRepository } from '../src/retrieval/embeddings.repository.js';
import { ContextRepository } from '../src/context/context.repository.js';
import { OperationRecoveryRepository } from '../src/ai-integration/worker/operation-recovery.repository.js';
import { OperationRecoveryService } from '../src/ai-integration/worker/operation-recovery.service.js';
import { OperationReaper } from '../src/ai-integration/worker/operation-reaper.js';
import { StrategyAiResultsService } from '../src/strategy/strategy-ai-results.service.js';
import { StrategyAiRepository } from '../src/strategy/strategy-ai.repository.js';
import { StrategyAnswersRepository } from '../src/strategy/strategy-answers.repository.js';
import { StrategyEvidenceRepository } from '../src/strategy/strategy-evidence.repository.js';
import { OperationResultsService } from '../src/ai-integration/worker/operation-results.service.js';
import { followUpGeneration } from './follow-up-generation.js';
import { InvalidStateTransitionError } from '../src/common/errors/persistence.errors.js';
import { parseConfig } from '../src/config/config.js';
import { BrandsRepository } from '../src/db/brands.repository.js';
import { aiOperations, aiOperationDiagnostics } from '../src/db/schema/ai-integration.js';
import { EL_OS_BRAND_ID as brandA } from '../src/db/seed-data.js';
import { validEnv } from './fixtures.js';
import { IngestionRepository } from '../src/ingestion/ingestion.repository.js';
import { ConflictsRepository } from '../src/knowledge/conflicts.repository.js';
import { ConflictsService } from '../src/knowledge/conflicts.service.js';
import { IngestionProgressService } from '../src/ingestion/ingestion-progress.service.js';

const { jest } = import.meta;
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const db = drizzle(pool);
const config = parseConfig(validEnv);
const operations = new AiOperationsRepository(db, config);
const outbox = new OutboxRepository(db);
const claims = new OperationRecoveryRepository();
const proposals = new ProposalsRepository(db);
const brands = new BrandsRepository(db);
const ingestion = new IngestionRepository(db);
const creator = new AiOperationsService(db, new InputSnapshotsRepository(db), operations, outbox);
const handlers = operationHandlers(config, {
  ingestion: ingestion,
  progress: new IngestionProgressService(
    ingestion,
    creator,
    new OperationDiagnosticsRepository(),
    config,
  ),
  conflicts: new ConflictsService(db, config, brands, new ConflictsRepository(db), creator),
  followUps: followUpGeneration(db, config, creator, ingestion),
  strategy: new StrategyAiResultsService(
    brands,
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
  new OperationDiagnosticsRepository(),
  freshnessChecker(brands, ingestion, new ConflictsRepository(db), new ContextRepository(db)),
  handlers,
);
const recovery = new OperationRecoveryService(db, operations, outbox, handlers);

const brandB = randomUUID();
const accepted = {
  output: { message: 'Recovery' },
  provenance: { prompt_version: null, model: null, pipeline_version: 'test' },
};
async function create(brandId = brandA) {
  return (
    await creator.create(brandId, {
      type: 'system.echo',
      requestId: randomUUID(),
      input: accepted.output,
      dependsOn: [],
      deadlineAt: new Date(Date.now() + 600_000),
    })
  ).operation;
}
async function running(brandId = brandA) {
  const row = await create(brandId);
  return operations.transition(brandId, row.id, 'queued', 'running');
}
beforeAll(() =>
  brands.insert(brandB, { slug: `recovery-${brandB}`, name: 'Other recovery brand' }),
);
afterAll(() => pool.end());

it('sets, renews, releases and clears a fenced lease with brand isolation', async () => {
  const row = await running();
  expect(row.leaseExpiresAt?.getTime()).toBeGreaterThan(Date.now());
  const until = new Date(Date.now() + 120_000);
  expect(await operations.renewLease(brandB, row.id, row.attempts, until)).toBe(false);
  expect(await operations.releaseLease(brandB, row.id, row.attempts)).toBe(false);
  expect(await operations.renewLease(brandA, row.id, 0, until)).toBe(false);
  expect(await operations.releaseLease(brandA, row.id, 0)).toBe(false);
  expect(await operations.renewLease(brandA, row.id, row.attempts, until)).toBe(true);
  expect((await operations.getById(brandA, row.id))?.leaseExpiresAt).toEqual(until);
  expect(await operations.releaseLease(brandA, row.id, row.attempts)).toBe(true);
  expect((await operations.getById(brandA, row.id))?.leaseExpiresAt?.getTime()).toBeLessThanOrEqual(
    Date.now(),
  );
  await recovery.requeue(row, { expectedAttempts: row.attempts, delayMs: 0 });
  expect((await operations.getById(brandA, row.id))?.leaseExpiresAt).toBeNull();
  expect(await operations.renewLease(brandA, row.id, row.attempts, until)).toBe(false);
});

it('rejects stale progress, transitions, failure diagnostics and acceptance after a new attempt starts', async () => {
  const first = await running();
  await recovery.requeue(first, { expectedAttempts: first.attempts, delayMs: 0 });
  const second = await operations.transition(brandA, first.id, 'queued', 'running');
  await expect(
    operations.saveRunningStep(brandA, first.id, { step: 'checking' }, first.attempts),
  ).rejects.toThrow(InvalidStateTransitionError);
  await expect(
    operations.saveRunningStep(brandB, first.id, { step: 'checking' }, second.attempts),
  ).rejects.toThrow(InvalidStateTransitionError);
  await expect(
    operations.transition(brandA, first.id, 'running', 'succeeded', {
      expectedAttempts: first.attempts,
    }),
  ).rejects.toThrow(InvalidStateTransitionError);
  await expect(results.accept(first, [], accepted)).rejects.toThrow(InvalidStateTransitionError);
  await expect(
    results.fail(first, { code: 'ai_failed', details: { code: 'old', retryable: false } }),
  ).rejects.toThrow(InvalidStateTransitionError);
  await expect(results.accept({ ...second, brandId: brandB }, [], accepted)).rejects.toThrow(
    InvalidStateTransitionError,
  );
  await expect(results.fail({ ...second, brandId: brandB }, { code: 'internal' })).rejects.toThrow(
    InvalidStateTransitionError,
  );
  expect(await proposals.listForOperation(brandA, first.id)).toEqual([]);
  expect(
    await db
      .select()
      .from(aiOperationDiagnostics)
      .where(
        and(
          eq(aiOperationDiagnostics.brandId, brandA),
          eq(aiOperationDiagnostics.operationId, first.id),
        ),
      ),
  ).toEqual([]);
  await results.accept(second, [], accepted);
  await expect(results.accept(second, [], accepted)).rejects.toThrow(InvalidStateTransitionError);
  expect(await proposals.listForOperation(brandA, first.id)).toHaveLength(1);
});

it('rolls back duplicate proposal acceptance at the unique index', async () => {
  const row = await running();
  await proposals.insert(brandA, {
    operationId: row.id,
    output: accepted.output,
    provenance: { promptVersion: null, modelVersion: null, pipelineVersion: 'first' },
  });
  await expect(results.accept(row, [], accepted)).resolves.toBeUndefined();
  expect(await operations.getById(brandA, row.id)).toMatchObject({ state: 'running', attempts: 1 });
  expect(await proposals.listForOperation(brandA, row.id)).toHaveLength(1);
});

it('atomically requeues with an outbox row, rolls both back on insert failure, and enforces the shared cap', async () => {
  const row = await running();
  const insert = jest
    .spyOn(outbox, 'insert')
    .mockRejectedValueOnce(new Error('Injected outbox failure'));
  await expect(recovery.requeue(row, { expectedAttempts: 1, delayMs: 2000 })).rejects.toThrow();
  insert.mockRestore();
  expect(await operations.getById(brandA, row.id)).toMatchObject({ state: 'running', attempts: 1 });
  expect(await outbox.listForOperation(brandA, row.id)).toHaveLength(1);
  await expect(
    recovery.requeue({ ...row, brandId: brandB }, { expectedAttempts: 1, delayMs: 0 }),
  ).rejects.toThrow(InvalidStateTransitionError);
  await recovery.requeue(row, { expectedAttempts: 1, delayMs: 2000 });
  expect(await operations.getById(brandA, row.id)).toMatchObject({
    state: 'queued',
    attempts: 1,
    leaseExpiresAt: null,
  });
  expect((await operations.getById(brandA, row.id))?.nextAttemptAt).toBeInstanceOf(Date);
  expect(await outbox.listForOperation(brandA, row.id)).toHaveLength(2);
  for (let attempt = 2; attempt <= 5; attempt++) {
    const next = await operations.transition(brandA, row.id, 'queued', 'running');
    await recovery.requeue(next, { expectedAttempts: next.attempts, delayMs: 0 });
  }
  expect(await operations.getById(brandA, row.id)).toMatchObject({
    state: 'failed',
    attempts: 5,
    failureCode: 'retries_exhausted',
    failureReason: 'The operation could not be completed after several attempts.',
    leaseExpiresAt: null,
  });
  expect(await outbox.listForOperation(brandA, row.id)).toHaveLength(5);
  expect(
    await db
      .select()
      .from(aiOperationDiagnostics)
      .where(
        and(
          eq(aiOperationDiagnostics.brandId, brandA),
          eq(aiOperationDiagnostics.operationId, row.id),
        ),
      ),
  ).toEqual([]);
});

it('claims across brands with SKIP LOCKED so concurrent recovery sweeps cannot take the same row', async () => {
  await db.transaction(async (existing) => {
    await claims.claimRecoverable(2_147_483_647, new Date(), existing);
    const first = await running();
    const second = await running(brandB);
    await operations.releaseLease(brandA, first.id, first.attempts);
    await operations.releaseLease(brandB, second.id, second.attempts);
    await db.transaction(async (txA) => {
      const a = await claims.claimRecoverable(1, new Date(Date.now() + 1), txA);
      expect(a).toHaveLength(1);
      await db.transaction(async (txB) => {
        await txB.execute(sql`set local lock_timeout = '1s'`);
        const b = await claims.claimRecoverable(1, new Date(Date.now() + 1), txB);
        expect(b).toHaveLength(1);
        expect(b[0]?.id).not.toBe(a[0]?.id);
        expect(new Set([a[0]?.brandId, b[0]?.brandId])).toEqual(new Set([brandA, brandB]));
      });
    });
  });
});

it('two concurrent reapers requeue each expired run once', async () => {
  await db.transaction(async (existing) => {
    await claims.claimRecoverable(2_147_483_647, new Date(), existing);
    const rows = await Promise.all([running(brandA), running(brandB)]);
    for (const row of rows) await operations.releaseLease(row.brandId, row.id, row.attempts);
    // Ensure release timestamps are strictly earlier than the sweeps' query timestamps.
    await db.execute(sql`select pg_sleep(0.005)`);
    const logger = { info: jest.fn(), error: jest.fn() };
    const queue = {
      jobState: () => Promise.resolve(undefined),
      removeJob: () => Promise.resolve(),
    };
    const ai = { cancel: jest.fn() };
    const usage = { fromStatus: () => Promise.resolve() };
    const first = new OperationReaper(
      db,
      claims,
      recovery,
      outbox,
      queue,
      ai,
      config,
      logger,
      usage,
    );
    const second = new OperationReaper(
      db,
      claims,
      recovery,
      outbox,
      queue,
      ai,
      config,
      logger,
      usage,
    );
    await Promise.all([first.sweep(), second.sweep()]);
    expect(logger.error).not.toHaveBeenCalled();
    for (const row of rows) {
      expect(await operations.getById(row.brandId, row.id)).toMatchObject({
        state: 'queued',
        attempts: 1,
      });
      expect(await outbox.listForOperation(row.brandId, row.id)).toHaveLength(2);
    }
    expect(logger.info).toHaveBeenCalledTimes(2);
  });
});

it('selects only expired running, overdue queued, and old queued without a pending outbox', async () => {
  const expired = await running();
  await operations.releaseLease(brandA, expired.id, expired.attempts);
  const overdue = await create();
  const lost = await create();
  const pending = await create();
  const healthy = await running();
  const [event] = await outbox.listForOperation(brandA, lost.id);
  if (!event) throw new Error('Missing outbox');
  await outbox.transition(brandA, event.id, 'pending', 'dispatched');
  const old = new Date(Date.now() - 120_000);
  await db
    .update(aiOperations)
    .set({ updatedAt: old })
    .where(and(eq(aiOperations.brandId, brandA), eq(aiOperations.id, lost.id)));
  await db
    .update(aiOperations)
    .set({ updatedAt: old })
    .where(and(eq(aiOperations.brandId, brandA), eq(aiOperations.id, pending.id)));
  await db
    .update(aiOperations)
    .set({ deadlineAt: old })
    .where(and(eq(aiOperations.brandId, brandA), eq(aiOperations.id, overdue.id)));
  await db.transaction(async (tx) => {
    const selected = await claims.claimRecoverable(1000, new Date(), tx);
    const ids = selected.map((row) => row.id);
    expect(ids).toEqual(expect.arrayContaining([expired.id, overdue.id]));
    expect(ids).not.toContain(lost.id);
    expect(ids).not.toContain(pending.id);
    expect(ids).not.toContain(healthy.id);
  });
  const lostRows = await claims.listLostQueueCandidates(1000, new Date(), 60_000, db);
  expect(lostRows.map((row) => row.id)).toContain(lost.id);
  expect(lostRows.map((row) => row.id)).not.toContain(pending.id);
  expect(lostRows.map((row) => row.id)).not.toContain(healthy.id);
  await expect(recovery.timeout({ ...overdue, brandId: brandB })).rejects.toThrow(
    InvalidStateTransitionError,
  );
});

async function lostCandidate(brandId = brandA) {
  const row = await create(brandId);
  const [event] = await outbox.listForOperation(brandId, row.id);
  if (!event) throw new Error('Missing outbox event');
  await outbox.transition(brandId, event.id, 'pending', 'dispatched');
  await db
    .update(aiOperations)
    .set({ updatedAt: new Date(Date.now() - 120_000) })
    .where(and(eq(aiOperations.brandId, brandId), eq(aiOperations.id, row.id)));
  return row;
}

it('scans lost entries across brands without blocking a concurrent queued-to-running transition', async () => {
  const a = await lostCandidate(brandA);
  const b = await lostCandidate(brandB);
  await db.transaction(async (scan) => {
    const candidates = await claims.listLostQueueCandidates(1000, new Date(), 60_000, scan);
    expect(candidates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: a.id, brandId: brandA }),
        expect.objectContaining({ id: b.id, brandId: brandB }),
      ]),
    );
    await db.transaction(async (writer) => {
      await writer.execute(sql`set local lock_timeout = '1s'`);
      await operations.transition(brandA, a.id, 'queued', 'running', {}, writer);
    });
  });
});

it('locks a still-eligible lost candidate with brand scoping and skips one another reaper holds', async () => {
  const row = await lostCandidate();
  await db.transaction(async (first) => {
    expect(
      await claims.claimLostQueueCandidate(brandB, row.id, row.attempts, new Date(), 60_000, first),
    ).toBeUndefined();
    expect(
      await claims.claimLostQueueCandidate(brandA, row.id, row.attempts, new Date(), 60_000, first),
    ).toMatchObject({ id: row.id, brandId: brandA });
    await db.transaction(async (second) => {
      await second.execute(sql`set local lock_timeout = '1s'`);
      expect(
        await claims.claimLostQueueCandidate(
          brandA,
          row.id,
          row.attempts,
          new Date(),
          60_000,
          second,
        ),
      ).toBeUndefined();
    });
  });
});

it.each([
  'running',
  'attempts',
  'pending outbox',
  'recent update',
  'future retry',
  'deadline',
] as const)(
  'rejects a lost candidate when %s changed before the guarded recheck',
  async (changed) => {
    const row = await lostCandidate();
    let attempts = row.attempts;
    if (changed === 'running')
      attempts = (await operations.transition(brandA, row.id, 'queued', 'running')).attempts;
    else if (changed === 'attempts') attempts++;
    else if (changed === 'pending outbox') await outbox.insert(brandA, { operationId: row.id });
    else {
      await db
        .update(aiOperations)
        .set(
          changed === 'recent update'
            ? { updatedAt: new Date() }
            : changed === 'future retry'
              ? { nextAttemptAt: new Date(Date.now() + 60_000) }
              : { deadlineAt: new Date(0) },
        )
        .where(and(eq(aiOperations.brandId, brandA), eq(aiOperations.id, row.id)));
    }
    await db.transaction(async (tx) => {
      expect(
        await claims.claimLostQueueCandidate(brandA, row.id, attempts, new Date(), 60_000, tx),
      ).toBeUndefined();
    });
  },
);

it('concurrent lost-entry reconciliation inserts just one pending redispatch per operation', async () => {
  await db.transaction(async (existing) => {
    await claims.claimRecoverable(2_147_483_647, new Date(), existing);
    const prior = await claims.listLostQueueCandidates(2_147_483_647, new Date(), 60_000, db);
    for (const candidate of prior) {
      await claims.claimLostQueueCandidate(
        candidate.brandId,
        candidate.id,
        candidate.attempts,
        new Date(),
        60_000,
        existing,
      );
    }
    const rows = await Promise.all([lostCandidate(brandA), lostCandidate(brandB)]);
    const logger = { info: jest.fn(), error: jest.fn() };
    const queue = {
      jobState: () => Promise.resolve(undefined),
      removeJob: () => Promise.resolve(),
    };
    const ai = { cancel: jest.fn() };
    const usage = { fromStatus: () => Promise.resolve() };
    const first = new OperationReaper(
      db,
      claims,
      recovery,
      outbox,
      queue,
      ai,
      config,
      logger,
      usage,
    );
    const second = new OperationReaper(
      db,
      claims,
      recovery,
      outbox,
      queue,
      ai,
      config,
      logger,
      usage,
    );
    await Promise.all([first.sweep(), second.sweep()]);
    expect(logger.error).not.toHaveBeenCalled();
    for (const row of rows) {
      const events = await outbox.listForOperation(row.brandId, row.id);
      expect(events).toHaveLength(2);
      expect(events.filter((event) => event.state === 'pending')).toHaveLength(1);
    }
  });
});
