import { randomUUID } from 'node:crypto';
import type { OperationUsageEntry } from '@elcode-org/contracts';
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { PinoLogger } from 'nestjs-pino';
import { Pool } from 'pg';
import { AiOperationsRepository } from '../src/ai-integration/ai-operations.repository.js';
import { AiOperationsService } from '../src/ai-integration/ai-operations.service.js';
import { InputSnapshotsRepository } from '../src/ai-integration/input-snapshots.repository.js';
import { OperationUsageRepository } from '../src/ai-integration/operation-usage.repository.js';
import { OutboxRepository } from '../src/ai-integration/outbox.repository.js';
import { OperationFinishLog } from '../src/ai-integration/worker/operation-finish-log.js';
import { parseConfig } from '../src/config/config.js';
import { BrandsRepository } from '../src/db/brands.repository.js';
import { aiOperations, aiOperationUsage, outboxEvents } from '../src/db/schema/ai-integration.js';
import { postCaptionRuns } from '../src/db/schema/captions.js';
import { posts } from '../src/db/schema/posts.js';
import { buildUsageReport } from '../src/reports/ai-usage-report.js';
import { AiUsageReportRepository } from '../src/reports/ai-usage-report.repository.js';
import { validEnv } from './fixtures.js';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const db = drizzle(pool);
const operations = new AiOperationsRepository(db, parseConfig(validEnv));
const service = new AiOperationsService(
  db,
  new InputSnapshotsRepository(db),
  operations,
  new OutboxRepository(db),
);
const usage = new OperationUsageRepository(db);
const reports = new AiUsageReportRepository(db);
const brands = new BrandsRepository(db);

const entry = (overrides: Partial<OperationUsageEntry> = {}): OperationUsageEntry => ({
  kind: 'text',
  model: 'model-a',
  requests: 2,
  unpriced_requests: 0,
  input_tokens: 1_000,
  output_tokens: 100,
  cost: '0.0125',
  currency: 'EGP',
  ...overrides,
});

let brandId: string;
let otherBrandId: string;
beforeEach(async () => {
  brandId = (await brands.create({ name: 'Usage', slug: `usage-${randomUUID()}` })).id;
  otherBrandId = (await brands.create({ name: 'Other', slug: `usage-${randomUUID()}` })).id;
});
afterEach(async () => {
  // Leave no pending dispatch for the suites that scan the whole outbox.
  for (const id of [brandId, otherBrandId])
    await db.delete(outboxEvents).where(eq(outboxEvents.brandId, id));
});
afterAll(async () => {
  await pool.end();
});

async function createOperation(brand = brandId, type = 'content.generate_captions') {
  const { operation } = await service.create(brand, {
    type: type as 'content.generate_captions',
    requestId: randomUUID(),
    input: { text: randomUUID() },
    dependsOn: [],
    deadlineAt: new Date(Date.now() + 60_000),
  });
  return operation;
}

async function finish(operation: { brandId: string; id: string }, to: 'succeeded' | 'failed') {
  await operations.transition(operation.brandId, operation.id, 'queued', 'running');
  return operations.transition(operation.brandId, operation.id, 'running', to, {
    failureCode: to === 'failed' ? 'ai_failed' : undefined,
    failureReason: to === 'failed' ? 'The AI service failed' : undefined,
  });
}

async function createPost(brand = brandId) {
  const [post] = await db.insert(posts).values({ brandId: brand, name: 'Post' }).returning();
  if (!post) throw new Error('post not created');
  return post.id;
}

async function linkToPost(operation: { brandId: string; id: string }, postId: string) {
  await db.insert(postCaptionRuns).values({
    brandId: operation.brandId,
    postId,
    operationId: operation.id,
    briefRevision: 1,
  });
}

describe('saving reported usage', () => {
  it('keeps only the first report, exactly, and never a second', async () => {
    const operation = await createOperation();
    expect(
      await usage.record(brandId, operation.id, 4_200, [
        entry({ cost: '0.0000000001' }),
        entry({
          kind: 'image',
          model: 'image-a',
          input_tokens: null,
          output_tokens: null,
          cost: null,
          currency: null,
          unpriced_requests: 2,
        }),
      ]),
    ).toBe(true);
    expect(await usage.record(brandId, operation.id, 9_999, [entry({ cost: '5' })])).toBe(false);
    const [stored] = await db.select().from(aiOperations).where(eq(aiOperations.id, operation.id));
    expect(stored?.aiDurationMs).toBe(4_200);
    const rows = await usage.listForOperations(brandId, [operation.id]);
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.kind === 'text')?.cost).toBe('0.0000000001');
  });

  it('marks a report with no model calls as reported', async () => {
    const operation = await createOperation();
    expect(await usage.record(brandId, operation.id, 10, [])).toBe(true);
    const [stored] = await db.select().from(aiOperations).where(eq(aiOperations.id, operation.id));
    expect(stored?.aiDurationMs).toBe(10);
  });

  it('never saves or reads usage across brands', async () => {
    const operation = await createOperation();
    expect(await usage.record(otherBrandId, operation.id, 1, [entry()])).toBe(false);
    await usage.record(brandId, operation.id, 1, [entry()]);
    expect(await usage.listForOperations(otherBrandId, [operation.id])).toEqual([]);
  });

  it('rejects rows that break the database rules', async () => {
    const operation = await createOperation();
    await expect(
      db.insert(aiOperationUsage).values({
        brandId,
        operationId: operation.id,
        kind: 'text',
        model: 'a',
        requests: 1,
        unpricedRequests: 2,
        inputTokens: null,
        outputTokens: null,
        cost: null,
        currency: null,
      }),
    ).rejects.toMatchObject({ cause: { code: '23514' } });
  });
});

describe('first start', () => {
  it('keeps the first start across a requeue', async () => {
    const operation = await createOperation();
    const first = await operations.transition(brandId, operation.id, 'queued', 'running');
    await operations.transition(brandId, operation.id, 'running', 'queued', {
      nextAttemptAt: new Date(),
    });
    const second = await operations.transition(brandId, operation.id, 'queued', 'running');
    expect(first.firstStartedAt).toBeInstanceOf(Date);
    expect(second.firstStartedAt).toEqual(first.firstStartedAt);
    expect(second.startedAt?.getTime()).toBeGreaterThanOrEqual(first.startedAt?.getTime() ?? 0);
  });
});

describe('finish log', () => {
  it('logs each finished operation once, after it finishes, with its usage', async () => {
    const lines: [Record<string, unknown>, string][] = [];
    const logger = {
      info: (fields: Record<string, unknown>, message: string) => lines.push([fields, message]),
      error: () => undefined,
    } as unknown as PinoLogger;
    const finishLog = new OperationFinishLog(db, operations, usage, logger);
    const running = await createOperation();
    await operations.transition(brandId, running.id, 'queued', 'running');
    const done = await createOperation();
    await usage.record(brandId, done.id, 900, [entry()]);
    await finish(done, 'failed');

    await finishLog.sweep();
    await finishLog.sweep();
    expect(lines.filter(([fields]) => fields.brand_id === brandId)).toEqual([
      [
        expect.objectContaining({
          operation_id: done.id,
          state: 'failed',
          failure_code: 'ai_failed',
          ai_ms: 900,
          usage_reported: true,
          cost_complete: true,
          cost: { EGP: '0.0125' },
        }),
        'AI operation finished',
      ],
    ]);
    const [stillRunning] = await db
      .select({ logged: aiOperations.finishLoggedAt })
      .from(aiOperations)
      .where(eq(aiOperations.id, running.id));
    expect(stillRunning?.logged).toBeNull();
  });

  it('waits for late usage before logging a finish that has none', async () => {
    const operation = await createOperation();
    await finish(operation, 'succeeded');
    const claim = (waitMs: number) =>
      db.transaction((tx) => operations.claimUnloggedFinishes(500, waitMs, tx));
    expect((await claim(60_000)).map((row) => row.id)).not.toContain(operation.id);
    expect((await claim(0)).map((row) => row.id)).toContain(operation.id);
  });

  it('does not log operations that finished before the column existed', async () => {
    const result = await db.execute<{ count: string }>(
      sql`SELECT count(*)::text AS count FROM ai_operations WHERE state IN ('succeeded','failed','cancelled') AND finish_logged_at IS NULL AND finished_at < now() - interval '1 day'`,
    );
    expect(result.rows[0]?.count).toBe('0');
  });
});

describe('usage report', () => {
  it('totals a post with its failed operations and nothing from other posts or brands', async () => {
    const postId = await createPost();
    const otherPostId = await createPost();
    const succeeded = await createOperation();
    const failed = await createOperation();
    const other = await createOperation();
    const brandWide = await createOperation(brandId, 'ingestion.extract_evidence');
    const foreign = await createOperation(otherBrandId);
    for (const operation of [succeeded, failed]) await linkToPost(operation, postId);
    await linkToPost(other, otherPostId);
    await linkToPost(foreign, await createPost(otherBrandId));
    await usage.record(brandId, succeeded.id, 1_000, [entry({ cost: '0.1' })]);
    await usage.record(brandId, failed.id, 500, [entry({ cost: '0.05' })]);
    await usage.record(brandId, other.id, 500, [entry({ cost: '7' })]);
    await usage.record(otherBrandId, foreign.id, 500, [entry({ cost: '9' })]);
    await finish(succeeded, 'succeeded');
    await finish(failed, 'failed');

    const forPost = await reports.listOperations(brandId, { postId });
    const rows = await usage.listForOperations(
      brandId,
      forPost.map(({ operation }) => operation.id),
    );
    const byOperation = new Map<string, typeof rows>();
    for (const row of rows)
      byOperation.set(row.operationId, [...(byOperation.get(row.operationId) ?? []), row]);
    const report = buildUsageReport(forPost, byOperation);
    expect(report.total).toMatchObject({
      operations: 2,
      states: { succeeded: 1, failed: 1 },
      cost: { EGP: '0.15' },
      complete: true,
    });

    const all = await reports.listOperations(brandId, {});
    expect(all.map(({ operation }) => operation.id).sort()).toEqual(
      [succeeded.id, failed.id, other.id, brandWide.id].sort(),
    );
    expect(all.find(({ operation }) => operation.id === brandWide.id)?.postId).toBeNull();
  });

  it('filters by creation time and finds a brand by slug or ID', async () => {
    const operation = await createOperation();
    expect(await reports.listOperations(brandId, { to: new Date(0) })).toEqual([]);
    expect(
      (await reports.listOperations(brandId, { from: new Date(Date.now() - 60_000) })).map(
        (item) => item.operation.id,
      ),
    ).toEqual([operation.id]);
    const brand = await reports.findBrand(brandId);
    expect(brand?.id).toBe(brandId);
    expect((await reports.findBrand(brand?.slug ?? ''))?.id).toBe(brandId);
    expect(await reports.findBrand('no-such-brand')).toBeUndefined();
  });
});
