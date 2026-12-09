import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { parseConfig } from '../src/config/config.js';
import { validEnv } from './fixtures.js';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { sql } from 'drizzle-orm';
import { migrateDatabase, migrationsFolder } from '../src/db/migrations.js';
import { seedDatabase, EL_OS_BRAND_ID } from '../src/db/seed-data.js';
import { BrandsRepository } from '../src/db/brands.repository.js';
import { InputSnapshotsRepository } from '../src/ai-integration/input-snapshots.repository.js';
import { AiOperationsRepository } from '../src/ai-integration/ai-operations.repository.js';
import { OutboxRepository } from '../src/ai-integration/outbox.repository.js';
import { ProposalsRepository } from '../src/ai-integration/proposals.repository.js';
import { AiOperationsService } from '../src/ai-integration/ai-operations.service.js';
import {
  InvalidStateTransitionError,
  IdempotencyConflictError,
} from '../src/common/errors/persistence.errors.js';
import type { OperationState } from '../src/ai-integration/state-machines.js';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const db = drizzle(pool);
const brands = new BrandsRepository(db);
const snapshots = new InputSnapshotsRepository(db);
const operations = new AiOperationsRepository(db, parseConfig(validEnv));
const outbox = new OutboxRepository(db);
const proposals = new ProposalsRepository(db);
const service = new AiOperationsService(db, snapshots, operations, outbox);
const brandA = EL_OS_BRAND_ID;
const brandB = randomUUID();
const args = () => ({
  type: 'parse_document' as const,
  requestId: randomUUID(),
  input: { text: 'hello' },
  dependsOn: [
    { record_type: 'file', record_id: '019a8f00-0000-7000-8000-000000000002', revision: 1 },
  ],
  deadlineAt: new Date(Date.now() + 60000),
});
const provenance = { promptVersion: '1', modelVersion: '1', pipelineVersion: '1' };
async function counts() {
  const result = await db.execute<{ snapshots: string; operations: string; outbox: string }>(
    sql`SELECT (SELECT count(*) FROM ai_input_snapshots)::text AS snapshots, (SELECT count(*) FROM ai_operations)::text AS operations, (SELECT count(*) FROM outbox_events)::text AS outbox`,
  );
  return result.rows[0];
}
beforeAll(async () => {
  await brands.insert(brandB, { slug: `test-${brandB}`, name: 'Other' });
});
afterAll(async () => {
  await pool.end();
});
it('migrates and seeds twice without changes', async () => {
  const before = await counts();
  const migrationsBefore = await db.execute(
    sql`SELECT * FROM drizzle.__drizzle_migrations ORDER BY id`,
  );
  const seedBefore = await brands.getById(brandA, brandA);
  await migrateDatabase(db);
  await migrateDatabase(db);
  await seedDatabase(db);
  await seedDatabase(db);
  expect(await counts()).toEqual(before);
  expect(
    (await db.execute(sql`SELECT * FROM drizzle.__drizzle_migrations ORDER BY id`)).rows,
  ).toEqual(migrationsBefore.rows);
  expect(await brands.getById(brandA, brandA)).toEqual(seedBefore);
  const result = await db.execute<{ count: string }>(
    sql`SELECT count(*)::text AS count FROM brands WHERE slug='el-os'`,
  );
  expect(result.rows[0]?.count).toBe('1');
  expect((await brands.getById(brandA, brandA))?.name).toBe('EL-OS');
});
it('keeps every applied migration matching its file content and journal time, so a rename applies nothing again', async () => {
  // Drizzle applies the journal entries newer than the last applied `created_at`.
  const journal = z
    .object({ entries: z.array(z.object({ tag: z.string(), when: z.number() })) })
    .parse(JSON.parse(readFileSync(join(migrationsFolder, 'meta/_journal.json'), 'utf8')));
  const hashes = journal.entries.map(({ tag }) =>
    createHash('sha256')
      .update(readFileSync(join(migrationsFolder, `${tag}.sql`), 'utf8'))
      .digest('hex'),
  );
  const applied = await db.execute<{ hash: string; created_at: string }>(
    sql`SELECT hash, created_at::text AS created_at FROM drizzle.__drizzle_migrations ORDER BY id`,
  );
  expect(applied.rows.map(({ hash }) => hash)).toEqual(hashes);
  expect(applied.rows.map(({ created_at }) => Number(created_at))).toEqual(
    journal.entries.map(({ when }) => when),
  );
});

it('creates the snapshot, queued operation and ordered pending outbox together', async () => {
  const input = args();
  const { operation, created } = await service.create(brandA, input);
  expect(created).toBe(true);
  expect(operation.state).toBe('queued');
  expect(operation.id[14]).toBe('7');
  expect(operation.attempts).toBe(0);
  const snapshot = await snapshots.getById(brandA, operation.snapshotId);
  expect(snapshot?.inputHash).toBe(operation.inputHash);
  expect(snapshot?.dependsOn).toEqual(input.dependsOn);
  const events = await outbox.listForOperation(brandA, operation.id);
  expect(events).toHaveLength(1);
  expect(events[0]?.state).toBe('pending');
  expect(typeof events[0]?.dispatchSequence).toBe('number');
  expect(() => JSON.stringify(events)).not.toThrow();
});
const edges: [OperationState, OperationState][] = [
  ['queued', 'running'],
  ['queued', 'failed'],
  ['queued', 'cancelled'],
  ['running', 'succeeded'],
  ['running', 'failed'],
  ['running', 'cancelled'],
  ['running', 'queued'],
];
it.each(edges)('persists operation %s -> %s with timestamps and side effects', async (from, to) => {
  let { operation } = await service.create(brandA, args());
  if (from === 'running')
    operation = await operations.transition(brandA, operation.id, 'queued', 'running');
  const nextAttemptAt = new Date(Date.now() + 5000);
  // The insert's updated_at comes from the database clock, a transition's from the Node clock;
  // the two can differ by a millisecond or more, so compare with Node time only.
  const before = Date.now();
  const updated = await operations.transition(brandA, operation.id, from, to, {
    nextAttemptAt,
    failureCode: 'TEST',
    failureReason: 'Test failure',
  });
  expect(updated.state).toBe(to);
  expect(updated.updatedAt.getTime()).toBeGreaterThanOrEqual(before);
  if (to === 'running') {
    expect(updated.attempts).toBe(1);
    expect(updated.startedAt).toBeInstanceOf(Date);
  }
  if (from === 'running' && to === 'queued') {
    expect(updated.nextAttemptAt).toEqual(nextAttemptAt);
    expect(updated.startedAt).toBeNull();
    expect(updated.attempts).toBe(1);
  }
  if (['failed', 'cancelled', 'succeeded'].includes(to))
    expect(updated.finishedAt).toBeInstanceOf(Date);
  if (to === 'failed') {
    expect(updated.failureCode).toBe('TEST');
    expect(updated.failureReason).toBe('Test failure');
  }
});
it('requires retry time and failure details, rejects disallowed and stale transitions', async () => {
  const { operation } = await service.create(brandA, args());
  await expect(operations.transition(brandA, operation.id, 'queued', 'succeeded')).rejects.toThrow(
    InvalidStateTransitionError,
  );
  await expect(operations.transition(brandA, operation.id, 'queued', 'failed')).rejects.toThrow();
  await operations.transition(brandA, operation.id, 'queued', 'running');
  await expect(operations.transition(brandA, operation.id, 'running', 'queued')).rejects.toThrow();
  await expect(operations.transition(brandA, operation.id, 'queued', 'running')).rejects.toThrow(
    InvalidStateTransitionError,
  );
  expect((await operations.getById(brandA, operation.id))?.attempts).toBe(1);
});
it('dispatches outbox once, rejects same-state and stale updates', async () => {
  const { operation } = await service.create(brandA, args());
  const event = (await outbox.listForOperation(brandA, operation.id))[0];
  if (!event) throw new Error('Missing outbox event');
  expect(await outbox.getById(brandA, event.id)).toEqual(event);
  const updated = await outbox.transition(brandA, event.id, 'pending', 'dispatched');
  expect(updated.dispatchedAt).toBeInstanceOf(Date);
  await expect(outbox.transition(brandA, event.id, 'dispatched', 'dispatched')).rejects.toThrow(
    InvalidStateTransitionError,
  );
  await expect(outbox.transition(brandA, event.id, 'pending', 'dispatched')).rejects.toThrow(
    InvalidStateTransitionError,
  );
});
it.each(['applied', 'rejected', 'stale'] as const)('decides proposal as %s once', async (to) => {
  const { operation } = await service.create(brandA, args());
  const proposal = await proposals.insert(brandA, {
    operationId: operation.id,
    output: { text: 'validated' },
    provenance,
  });
  expect(await proposals.getById(brandA, proposal.id)).toEqual(proposal);
  expect(await proposals.listForOperation(brandA, operation.id)).toEqual([proposal]);
  const updated = await proposals.transition(brandA, proposal.id, 'available', to);
  if (to === 'stale') expect(updated.decidedAt).toBeNull();
  else expect(updated.decidedAt).toBeInstanceOf(Date);
  await expect(proposals.transition(brandA, proposal.id, to, 'available')).rejects.toThrow(
    InvalidStateTransitionError,
  );
  await expect(proposals.transition(brandA, proposal.id, 'available', to)).rejects.toThrow(
    InvalidStateTransitionError,
  );
});
it('scopes every public repository read and transition and rejects cross-brand inserts', async () => {
  const { operation } = await service.create(brandA, args());
  const event = (await outbox.listForOperation(brandA, operation.id))[0];
  if (!event) throw new Error('Missing outbox event');
  const proposal = await proposals.insert(brandA, {
    operationId: operation.id,
    output: {},
    provenance,
  });
  expect(await brands.getById(brandB, brandA)).toBeUndefined();
  expect((await brands.getById(brandB, brandB))?.name).toBe('Other');
  await expect(brands.insert(brandA, { slug: 'replacement', name: 'Forbidden' })).rejects.toThrow();
  expect(await snapshots.getById(brandB, operation.snapshotId)).toBeUndefined();
  expect(await operations.getById(brandB, operation.id)).toBeUndefined();
  expect(await operations.getByRequestId(brandB, operation.requestId)).toBeUndefined();
  expect(await outbox.getById(brandB, event.id)).toBeUndefined();
  expect(await outbox.listForOperation(brandB, operation.id)).toEqual([]);
  expect(await proposals.getById(brandB, proposal.id)).toBeUndefined();
  expect(await proposals.listForOperation(brandB, operation.id)).toEqual([]);
  await expect(operations.transition(brandB, operation.id, 'queued', 'running')).rejects.toThrow(
    InvalidStateTransitionError,
  );
  await expect(outbox.transition(brandB, event.id, 'pending', 'dispatched')).rejects.toThrow(
    InvalidStateTransitionError,
  );
  await expect(proposals.transition(brandB, proposal.id, 'available', 'applied')).rejects.toThrow(
    InvalidStateTransitionError,
  );
  await expect(
    operations.insert(brandB, {
      type: operation.type,
      requestId: randomUUID(),
      snapshotId: operation.snapshotId,
      inputHash: operation.inputHash,
      deadlineAt: operation.deadlineAt,
    }),
  ).rejects.toThrow();
  await expect(outbox.insert(brandB, { operationId: operation.id })).rejects.toThrow();
  await expect(
    proposals.insert(brandB, { operationId: operation.id, output: {}, provenance }),
  ).rejects.toThrow();
  const bSnapshot = await snapshots.insert(brandB, { input: {}, dependsOn: [], inputHash: 'b' });
  expect(await snapshots.getById(brandA, bSnapshot.id)).toBeUndefined();
  expect((await operations.getById(brandA, operation.id))?.state).toBe('queued');
  expect((await outbox.getById(brandA, event.id))?.state).toBe('pending');
  expect((await proposals.getById(brandA, proposal.id))?.state).toBe('available');
});
it('returns identical idempotent input without extra rows and rejects conflicts without leaking data', async () => {
  const input = args();
  const first = await service.create(brandA, input);
  const before = await counts();
  expect(await service.create(brandA, input)).toEqual({
    operation: first.operation,
    created: false,
  });
  await expect(service.create(brandA, { ...input, input: { text: 'different' } })).rejects.toThrow(
    IdempotencyConflictError,
  );
  await expect(service.create(brandB, input)).rejects.toThrow(new IdempotencyConflictError());
  expect(await counts()).toEqual(before);
});
it('handles simultaneous matching request IDs with exactly one atomic insert', async () => {
  const input = args();
  const before = await counts();
  const results = await Promise.all(Array.from({ length: 4 }, () => service.create(brandA, input)));
  expect(results.filter((r) => r.created)).toHaveLength(1);
  expect(new Set(results.map((r) => r.operation.id)).size).toBe(1);
  const after = await counts();
  expect(Number(after?.snapshots) - Number(before?.snapshots)).toBe(1);
  expect(Number(after?.operations) - Number(before?.operations)).toBe(1);
  expect(Number(after?.outbox) - Number(before?.outbox)).toBe(1);
});
it('rolls back snapshot and operation when outbox insert fails', async () => {
  class FailingOutbox extends OutboxRepository {
    override insert(): ReturnType<OutboxRepository['insert']> {
      return Promise.reject(new Error('injected outbox failure'));
    }
  }
  const failing = new AiOperationsService(db, snapshots, operations, new FailingOutbox(db));
  const before = await counts();
  const input = args();
  await expect(failing.create(brandA, input)).rejects.toThrow('injected outbox failure');
  expect(await operations.getByRequestId(brandA, input.requestId)).toBeUndefined();
  expect(await counts()).toEqual(before);
});
it('writes no snapshot, operation or outbox row when a create precondition fails', async () => {
  const before = await counts();
  const input = args();
  await expect(
    service.create(brandA, input, async (tx) => {
      expect(await brands.getRevisionForShare(brandA, brandA, tx)).toBe(1);
      throw new Error('injected create precondition failure');
    }),
  ).rejects.toThrow('injected create precondition failure');
  expect(await operations.getByRequestId(brandA, input.requestId)).toBeUndefined();
  expect(await counts()).toEqual(before);
});

it('enforces snapshot immutability even through raw SQL', async () => {
  const { operation } = await service.create(brandA, args());
  await expect(
    db.execute(
      sql`UPDATE ai_input_snapshots SET input = '{}'::jsonb WHERE id = ${operation.snapshotId} AND brand_id = ${brandA}`,
    ),
  ).rejects.toThrow();
  expect((await snapshots.getById(brandA, operation.snapshotId))?.input).toEqual({ text: 'hello' });
});

it('rejects simultaneous conflicting payloads for the same request ID', async () => {
  const input = args();
  const before = await counts();
  const outcomes = await Promise.allSettled([
    service.create(brandA, input),
    service.create(brandA, { ...input, input: { text: 'competing input' } }),
  ]);
  expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
  const rejected = outcomes.find((outcome) => outcome.status === 'rejected');
  if (!rejected) throw new Error('Expected idempotency conflict');
  expect(rejected.reason).toBeInstanceOf(IdempotencyConflictError);
  const after = await counts();
  expect(Number(after?.snapshots) - Number(before?.snapshots)).toBe(1);
  expect(Number(after?.operations) - Number(before?.operations)).toBe(1);
  expect(Number(after?.outbox) - Number(before?.outbox)).toBe(1);
});
it('rejects invalid states at the database boundary', async () => {
  const { operation } = await service.create(brandA, args());
  await expect(
    db.execute(
      sql`UPDATE ai_operations SET state='unknown' WHERE id=${operation.id} AND brand_id=${brandA}`,
    ),
  ).rejects.toThrow();
  await expect(
    db.execute(
      sql`UPDATE outbox_events SET state='unknown' WHERE operation_id=${operation.id} AND brand_id=${brandA}`,
    ),
  ).rejects.toThrow();
  const proposal = await proposals.insert(brandA, {
    operationId: operation.id,
    output: {},
    provenance,
  });
  await expect(
    db.execute(
      sql`UPDATE ai_proposals SET state='unknown' WHERE id=${proposal.id} AND brand_id=${brandA}`,
    ),
  ).rejects.toThrow();
});
