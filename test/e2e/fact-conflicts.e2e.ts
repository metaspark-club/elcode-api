import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { z } from 'zod';
import { aiOperations, inputSnapshots } from '../../src/db/schema/ai-integration.js';
import { facts } from '../../src/db/schema/facts.js';
import { ingestionJobs, pendingIngestionBatches } from '../../src/db/schema/ingestion.js';
import { contractBody, ingestionBrand, postJson, processing } from '../ingestion-http.js';
import { PipelineHarness, poll } from './harness.js';

const harness = new PipelineHarness();
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const db = drizzle(pool);
const recordId = z.object({ id: z.uuid() });
const conflictList = z.object({
  conflicts: z.array(
    z.object({
      id: z.uuid(),
      operation_id: z.uuid(),
      status: z.enum(['open', 'resolved', 'dismissed']),
      revision: z.number(),
      statements: z.array(z.object({ id: z.uuid(), kind: z.string(), text: z.string() })),
    }),
  ),
});

const list = async (brandId: string) =>
  conflictList.parse(
    await contractBody(await harness.requestBrand(brandId, '/conflicts'), 200, 'api-conflict-list'),
  ).conflicts;

async function confirm(brandId: string, statement: string, field: string) {
  const { id } = recordId.parse(
    await contractBody(
      await harness.requestBrand(
        brandId,
        '/facts',
        postJson({
          statement,
          type: 'policy',
          linked_fields: [field],
        }),
      ),
      201,
      'api-fact',
    ),
  );
  expect(
    await contractBody(
      await harness.requestBrand(
        brandId,
        `/facts/${id}/confirm`,
        postJson({
          expected_revision: 1,
          public_use: 'yes',
        }),
      ),
      200,
      'api-fact',
    ),
  ).toMatchObject({ in_conflict: false });
  return id;
}

async function createNote(brandId: string, name: string, text: string) {
  const { file } = z
    .object({ file: recordId })
    .parse(
      await contractBody(
        await harness.requestBrand(brandId, '/notes', postJson({ name, text })),
        201,
        'api-source-file-detail',
      ),
    );
  return file.id;
}

beforeAll(() => harness.start());
afterEach(async () => {
  await harness.stopWorker();
});
afterAll(async () => {
  try {
    await harness.stop();
  } finally {
    await pool.end();
  }
});

it('queues successive conflict pages with a brand-scoped cursor and wraps', async () => {
  const brand = await ingestionBrand(harness, `Conflict pages ${randomUUID()}`);
  const other = await ingestionBrand(harness, `Other conflict pages ${randomUUID()}`);
  const topics = [
    'Studio hours',
    'Equipment maintenance',
    'Membership cancellation',
    'Guest access',
    'Class reservations',
    'Parking permits',
    'Locker assignments',
    'Towel service',
    'Accessibility accommodations',
    'Delivery scheduling',
    'Uniform requirements',
  ];
  await db.insert(facts).values(
    [brand, other].flatMap((brandId) =>
      topics.flatMap((topic, index) =>
        [1, 2].map((version) => ({
          brandId,
          statement: `${topic} version ${String(version)}.`,
          type: 'policy' as const,
          status: 'confirmed' as const,
          linkedFields: [`s3.group${String(index).padStart(2, '0')}`],
        })),
      ),
    ),
  );
  const detect = async (brandId: string) => {
    const { operation_id: id } = z
      .object({ operation_id: z.uuid() })
      .parse(
        await contractBody(
          await harness.requestBrand(brandId, '/conflicts/detect', { method: 'POST' }),
          202,
          'api-conflict-detection',
        ),
      );
    const [row] = await db
      .select({ input: inputSnapshots.input })
      .from(aiOperations)
      .innerJoin(
        inputSnapshots,
        and(
          eq(aiOperations.snapshotId, inputSnapshots.id),
          eq(aiOperations.brandId, inputSnapshots.brandId),
        ),
      )
      .where(and(eq(aiOperations.brandId, brandId), eq(aiOperations.id, id)));
    return z
      .object({ clusters: z.array(z.object({ statements: z.array(z.object({ id: z.uuid() })) })) })
      .parse(row?.input).clusters;
  };
  const first = await detect(brand);
  expect(first).toHaveLength(10);
  expect(await detect(other)).toHaveLength(10);
  const last = await detect(brand);
  expect(last).toHaveLength(1);
  expect(
    new Set([...first, ...last].flatMap(({ statements }) => statements.map(({ id }) => id))).size,
  ).toBe(22);
  expect(await detect(brand)).toEqual(first);
});

it('detects conflicting opening hours from two sources without field hints', async () => {
  const brand = await ingestionBrand(harness, `Subject conflicts ${randomUUID()}`);
  const sources = [
    { name: 'Class schedule', text: 'The studio is open daily 06:00-23:00.' },
    { name: 'Website', text: 'The studio is open daily 07:00-22:00.' },
  ];
  const files = await Promise.all(
    sources.map(async ({ name, text }) => ({ fileId: await createNote(brand, name, text), text })),
  );
  await harness.startWorker();
  const evidence = await Promise.all(
    files.map(async ({ fileId, text }) => {
      await poll(
        () => processing(harness, brand, fileId),
        (file) => file?.state === 'ready_for_review',
        12_000,
      );
      const { items } = z
        .object({ items: z.tuple([z.object({ id: z.uuid(), field_hints: z.tuple([]) })]) })
        .parse(
          await contractBody(
            await harness.requestBrand(brand, `/evidence?file=${fileId}&status=proposed`),
            200,
            'api-evidence-list',
          ),
        );
      return { id: items[0].id, kind: 'evidence', text };
    }),
  );
  const conflicts = await poll(
    () => list(brand),
    (rows) => rows.length > 0,
    10_000,
  );
  expect(conflicts).toHaveLength(1);
  expect(conflicts[0]).toMatchObject({
    status: 'open',
    statements: evidence.toSorted((a, b) => a.id.localeCompare(b.id)),
  });
});

it('coalesces uploads, detects and reviews conflicts without changing fact eligibility', async () => {
  const brand = await ingestionBrand(harness, `Conflicts ${randomUUID()}`);
  const other = await ingestionBrand(harness, `Other conflicts ${randomUUID()}`);
  const hours = await confirm(brand, 'The studio opens at 06:00.', 's3.hours');
  const returns = await confirm(brand, 'Returns are accepted for 30 days.', 's3.returns');
  await confirm(brand, 'Returns are accepted for 14 days.', 's3.returns');
  // These rows model legacy prices saved before fact writes began rejecting them.
  await db.insert(facts).values(
    ['The pass costs USD 20.', 'The price is 30$.'].map((statement) => ({
      brandId: other,
      statement,
      type: 'policy' as const,
      status: 'confirmed' as const,
      linkedFields: ['s3.hours'],
    })),
  );
  const detect = (id: string) => harness.requestBrand(id, '/conflicts/detect', { method: 'POST' });
  expect(await contractBody(await detect(other), 202, 'api-conflict-detection')).toEqual({
    operation_id: null,
  });

  const website = await createNote(brand, 'Website', 'The studio opens at 07:00.');
  const priceList = await createNote(brand, 'Price list', 'The day pass costs EGP 200.');
  const [pending] = await db
    .select()
    .from(pendingIngestionBatches)
    .where(eq(pendingIngestionBatches.brandId, brand));
  if (!pending) throw new Error('Expected a pending batch after starting both jobs');
  await harness.startWorker({ INGESTION_BATCH_QUIET_MS: '900' });
  const waitUntilReady = (id: string) =>
    poll(
      () => processing(harness, brand, id),
      (file) => file?.state === 'ready_for_review',
      12_000,
    );
  await Promise.all([waitUntilReady(website), waitUntilReady(priceList)]);
  const conflicts = await poll(
    () => list(brand),
    (rows) => rows.length === 2,
    10_000,
  );
  const operations = await db
    .select()
    .from(aiOperations)
    .where(
      and(eq(aiOperations.brandId, brand), eq(aiOperations.type, 'ingestion.detect_conflicts')),
    );
  expect(operations).toHaveLength(1);
  const [operation] = operations;
  if (!operation) throw new Error('Expected a detection operation');
  const jobs = await db
    .select({ updatedAt: ingestionJobs.updatedAt })
    .from(ingestionJobs)
    .where(eq(ingestionJobs.brandId, brand));
  const lastFinishedAt = Math.max(...jobs.map(({ updatedAt }) => updatedAt.getTime()));
  expect(operation.createdAt.getTime() - lastFinishedAt).toBeGreaterThanOrEqual(850);
  expect(operation.requestId).toBe(pending.id);
  expect(conflicts.every(({ operation_id }) => operation_id === operation.id)).toBe(true);
  expect(await list(other)).toEqual([]);
  const opening = conflicts.find(({ statements }) => statements.some(({ id }) => id === hours));
  const returnsConflict = conflicts.find(({ statements }) =>
    statements.some(({ id }) => id === returns),
  );
  if (!opening || !returnsConflict)
    throw new Error('Opening hours and returns conflicts are missing');
  expect(opening.statements).toEqual(
    expect.arrayContaining([
      { id: hours, kind: 'fact', text: 'The studio opens at 06:00.' },
      { id: expect.any(String) as unknown, kind: 'evidence', text: 'The studio opens at 07:00.' },
    ]),
  );
  const [followUp] = await poll(
    () =>
      db
        .select({ input: inputSnapshots.input })
        .from(aiOperations)
        .innerJoin(
          inputSnapshots,
          and(
            eq(aiOperations.snapshotId, inputSnapshots.id),
            eq(aiOperations.brandId, inputSnapshots.brandId),
          ),
        )
        .where(
          and(
            eq(aiOperations.brandId, brand),
            eq(aiOperations.type, 'ingestion.generate_questions'),
          ),
        ),
    (rows) => rows.length === 1,
    8_000,
  );
  if (!followUp) throw new Error('Expected follow-up generation after conflict detection');
  expect(
    z
      .object({ conflicts: z.array(z.object({ ids: z.array(z.string()) })) })
      .parse(followUp.input)
      .conflicts.map(({ ids }) => ids.toSorted()),
  ).toEqual(
    expect.arrayContaining(
      conflicts.map(({ statements }) => statements.map(({ id }) => id).toSorted()),
    ),
  );
  const eligibleFact = async () => {
    const { facts } = z
      .object({ facts: z.array(z.object({ id: z.uuid(), in_conflict: z.boolean() })) })
      .parse(
        await contractBody(
          await harness.requestBrand(brand, '/facts?eligible=true'),
          200,
          'api-fact-list',
        ),
      );
    return facts.find(({ id }) => id === hours);
  };
  expect(await eligibleFact()).toEqual({ id: hours, in_conflict: true });

  const resolve = (brandId: string, body: unknown) =>
    harness.requestBrand(brandId, `/conflicts/${opening.id}/resolve`, postJson(body));
  const keepBoth = {
    expected_revision: 1,
    kept_statement_ids: opening.statements.map(({ id }) => id),
  };
  expect((await resolve(other, { ...keepBoth, note: 'Different dates' })).status).toBe(404);
  expect(
    (await resolve(brand, { expected_revision: 1, kept_statement_ids: [returns] })).status,
  ).toBe(400);
  expect((await resolve(brand, keepBoth)).status).toBe(400);
  expect(
    await contractBody(
      await resolve(brand, { ...keepBoth, note: 'Different dates' }),
      200,
      'api-conflict',
    ),
  ).toMatchObject({
    status: 'resolved',
    revision: 2,
    resolution: { kept_statement_ids: keepBoth.kept_statement_ids, note: 'Different dates' },
    decided_by: 'local_user',
    decided_at: expect.any(String) as unknown,
  });
  expect((await resolve(brand, { ...keepBoth, note: 'Late update' })).status).toBe(409);
  expect((await list(brand)).map(({ status }) => status)).toEqual(['open', 'resolved']);
  expect(await eligibleFact()).toEqual({ id: hours, in_conflict: false });

  const dismiss = (brandId: string) =>
    harness.requestBrand(
      brandId,
      `/conflicts/${returnsConflict.id}/dismiss`,
      postJson({ expected_revision: 1 }),
    );
  expect((await dismiss(other)).status).toBe(404);
  expect(await contractBody(await dismiss(brand), 200, 'api-conflict')).toMatchObject({
    status: 'dismissed',
    revision: 2,
    resolution: null,
    decided_by: 'local_user',
  });
  expect((await dismiss(brand)).status).toBe(409);

  await contractBody(
    await harness.requestBrand(brand, `/files/${website}/archive`, { method: 'POST' }),
    200,
    'api-source-file',
  );
  const manual = z
    .object({ operation_id: z.uuid() })
    .parse(await contractBody(await detect(brand), 202, 'api-conflict-detection')).operation_id;
  const [manualSnapshot] = await db
    .select({ input: inputSnapshots.input })
    .from(aiOperations)
    .innerJoin(
      inputSnapshots,
      and(
        eq(aiOperations.snapshotId, inputSnapshots.id),
        eq(aiOperations.brandId, inputSnapshots.brandId),
      ),
    )
    .where(and(eq(aiOperations.brandId, brand), eq(aiOperations.id, manual)));
  expect(manualSnapshot?.input).toMatchObject({
    clusters: [{ statements: returnsConflict.statements.map(({ id, text }) => ({ id, text })) }],
  });
  await poll(
    () =>
      harness
        .requestBrand(brand, `/operations/${manual}`)
        .then((response) => contractBody(response, 200, 'api-operation')),
    (value) => z.object({ state: z.literal('succeeded') }).safeParse(value).success,
    8_000,
  );
  expect((await list(brand)).map(({ status }) => status).toSorted()).toEqual([
    'dismissed',
    'resolved',
  ]);
});
