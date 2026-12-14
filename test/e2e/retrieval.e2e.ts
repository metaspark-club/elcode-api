import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { z } from 'zod';
import { parseConfig } from '../../src/config/config.js';
import { aiOperations, inputSnapshots } from '../../src/db/schema/ai-integration.js';
import { itemEmbeddings } from '../../src/db/schema/embeddings.js';
import {
  contractBody,
  ingestionBrand,
  postJson,
  processing,
  uploadDocument,
} from '../ingestion-http.js';
import { retrievalFixtures } from '../retrieval-fixtures.js';
import { cleanSourceObjects, sourceTestStorage } from '../source-storage.js';
import { PipelineHarness, poll } from './harness.js';

// Retrieval for posts through the API, the worker and the mock (D-48): from an uploaded file to
// the passage inside the caption request.
delete process.env.CONTENT_AI_SERVICE_URL;

const harness = new PipelineHarness();
const config = parseConfig(process.env);
const storage = sourceTestStorage(config);
const pool = new Pool({ connectionString: config.DATABASE_URL });
const db = drizzle(pool);
const bytes = Buffer.from('%PDF-1.7\n');
let brand: string;

beforeAll(async () => {
  await harness.start({}, { MOCK_AI_SUCCESS_DELAY_MS: '1000' });
  brand = await ingestionBrand(harness, 'Retrieval ' + randomUUID());
});
afterAll(async () => {
  try {
    await harness.stop();
    if (brand) await cleanSourceObjects(storage, config.S3_BUCKET, brand);
  } finally {
    storage.destroy();
    await pool.end();
  }
});

const snapshot = z.object({
  snapshot: z.object({
    retrieval_candidates: z.object({
      passages: z.array(z.object({ text: z.string(), source: z.unknown() })),
    }),
  }),
});
const captions = z.object({
  generation: z.object({
    operation_id: z.uuid(),
    state: z.string(),
    failure: z.string().nullable(),
  }),
});

it('sends a reviewed passage with the caption request, and drops the result when its file is replaced', async () => {
  const request = (path: string, init?: RequestInit) => harness.requestBrand(brand, path, init);
  const put = (path: string, body: unknown) => request(path, { ...postJson(body), method: 'PUT' });
  const source = await uploadDocument(harness, brand, 'programme.pdf', bytes);
  const usage = await put(`${source.revisionPath}/usage`, {
    expected_revision: null,
    decision: 'use_in_posts',
    rights_confirmed: true,
    people_present: false,
    people_consent: null,
  });
  expect(usage.status).toBe(200);
  const text = 'Kettlebell classes run daily.';
  await contractBody(
    await request(
      `${source.revisionPath}/replacement-text`,
      postJson({ text: `${text}\n\nKettlebell classes cost 50 EGP.` }),
    ),
    202,
    'api-processing-file',
  );
  await harness.startWorker();
  await poll(
    () => processing(harness, brand, source.fileId),
    (row) => row?.state === 'ready_for_review',
    20_000,
    100,
  );

  await retrievalFixtures(db).publish(brand);
  const post = z
    .object({ id: z.uuid() })
    .parse(
      await contractBody(
        await request('/posts', postJson({ name: 'Retrieval e2e', package_version: 1 })),
        201,
        'api-post',
      ),
    );
  const saved = await put(`/posts/${post.id}/brief`, {
    expected_revision: 1,
    package_version: 1,
    objective_id: 'o1',
    segment_id: 'a1',
    pillar_id: 'p1',
    campaign_id: null,
    cta_id: null,
    customer_action: 'book',
    prices: [],
  });
  expect(saved.status).toBe(200);

  const found = async () =>
    snapshot
      .parse(
        await contractBody(await request(`/posts/${post.id}/context`), 200, 'api-post-context'),
      )
      .snapshot.retrieval_candidates.passages.map((passage) => passage.text);
  // Its claim hasn't been reviewed yet.
  expect(await found()).toEqual([]);

  const { items } = z
    .object({ items: z.array(z.object({ id: z.uuid(), quote: z.string() })) })
    .parse(await contractBody(await request('/evidence'), 200, 'api-evidence-list'));
  expect(items.map((item) => item.quote)).toEqual([text]);
  await contractBody(
    await request(
      `/evidence/${items[0]?.id ?? ''}/confirm`,
      postJson({
        expected_revision: 1,
        statement: text,
        type: 'policy',
        support_level: 'documented',
        public_use: 'yes',
        condition: null,
        valid_from: null,
        valid_to: null,
      }),
    ),
    200,
    'api-evidence-confirmation',
  );
  expect(await found()).toEqual([text]);

  // The worker embeds the fact, both screened passages and the brief.
  await poll(
    () =>
      db
        .select({ type: itemEmbeddings.itemType, model: itemEmbeddings.model })
        .from(itemEmbeddings)
        .where(eq(itemEmbeddings.brandId, brand)),
    (rows) =>
      ['fact', 'passage', 'query'].every((type) => rows.some((row) => row.type === type)) &&
      rows.every((row) => row.model === 'mock-ai'),
    30_000,
    100,
  );
  expect(await found()).toEqual([text]);

  const asked = captions.parse(
    await contractBody(
      await request(`/posts/${post.id}/captions`, postJson({ expected_brief_revision: 2 })),
      202,
      'api-post-captions',
    ),
  );
  const [sent] = await db
    .select({ input: inputSnapshots.input })
    .from(aiOperations)
    .innerJoin(inputSnapshots, eq(inputSnapshots.id, aiOperations.snapshotId))
    .where(eq(aiOperations.id, asked.generation.operation_id));
  expect(snapshot.parse(sent?.input).snapshot.retrieval_candidates.passages).toEqual([
    {
      text,
      source: {
        source_id: source.fileId,
        source_revision_id: source.revisionId,
        locator: 'P1',
      },
    },
  ]);

  await uploadDocument(harness, brand, 'programme-2.pdf', bytes, source);
  const done = await poll(
    async () =>
      captions.parse(
        await contractBody(await request(`/posts/${post.id}/captions`), 200, 'api-post-captions'),
      ),
    ({ generation }) => !['queued', 'running'].includes(generation.state),
    10_000,
    50,
  );
  expect(done.generation.failure).toContain('changed');
  expect(await found()).toEqual([]);
}, 90_000);
