import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { z } from 'zod';
import { briefReferences } from '../../src/content/brief.rules.js';
import { aiOperations } from '../../src/db/schema/ai-integration.js';
import { postCaptionRuns } from '../../src/db/schema/captions.js';
import { generatedAssets } from '../../src/db/schema/designs.js';
import { sourceUsageDecisions } from '../../src/db/schema/source-usage.js';
import { sourceFiles, sourceRevisions } from '../../src/db/schema/sources.js';
import { strategyPackageVersions } from '../../src/db/schema/strategy.js';
import type { PackageContent } from '../../src/strategy/strategy-package.rules.js';
import { insertFact } from '../fact-fixtures.js';
import { contractBody, ingestionBrand, postJson } from '../ingestion-http.js';
import { PipelineHarness, poll } from './harness.js';

// The captions flow through the API, the worker and the mock's content operations (D-36).
// Without CONTENT_AI_SERVICE_URL every content call goes to the mock.
delete process.env.CONTENT_AI_SERVICE_URL;

const harness = new PipelineHarness();
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const db = drizzle(pool);

const captions = z.object({
  generation: z
    .object({
      operation_id: z.uuid(),
      state: z.string(),
      failure: z.string().nullable(),
      result: z
        .object({
          candidates: z.array(
            z.object({
              id: z.string(),
              caption: z.string(),
              claims: z.array(z.object({ text: z.string(), support: z.string().nullable() })),
            }),
          ),
          question: z.string().nullable(),
        })
        .nullable(),
    })
    .nullable(),
  caption: z
    .object({
      revision: z.number(),
      text: z.string(),
      approved: z.boolean(),
      fact_ids: z.array(z.string()),
    })
    .nullable(),
  rewrite: z
    .object({
      id: z.uuid(),
      state: z.string(),
      failure: z.string().nullable(),
      result: z.object({ options: z.array(z.object({ text: z.string() })) }).nullable(),
    })
    .nullable(),
});

/** A published version whose brief lists hold one row each. */
function packageContent(): PackageContent {
  const rows: Record<string, string> = {
    's4.objectives': 'o1',
    's3.segments': 'a1',
    's7.pillars': 'p1',
    's7.campaigns': 'c1',
    's4.ctas': 'cta1',
  };
  return {
    schema_version: 3,
    gaps: [],
    facts: [],
    assets: [],
    sections: [
      {
        section_id: 's3',
        review: null,
        questions: Object.values(briefReferences).map(({ questionId, fieldKey }) => ({
          question_id: questionId,
          revision: 1,
          state: 'answered' as const,
          value: { [fieldKey]: rows[fieldKey] ? [{ id: rows[fieldKey], name: 'Row' }] : [] },
        })),
      },
    ],
  };
}

async function postWithBrief(brandId: string) {
  await db
    .insert(strategyPackageVersions)
    .values({ brandId, number: 1, content: packageContent() });
  const post = z
    .object({ id: z.uuid(), brief: z.object({ revision: z.number() }) })
    .parse(
      await contractBody(
        await harness.requestBrand(
          brandId,
          '/posts',
          postJson({ name: 'Captions e2e', package_version: 1 }),
        ),
        201,
        'api-post',
      ),
    );
  const saved = await harness.requestBrand(brandId, `/posts/${post.id}/brief`, {
    ...postJson({
      expected_revision: post.brief.revision,
      package_version: 1,
      objective_id: 'o1',
      segment_id: 'a1',
      pillar_id: 'p1',
      campaign_id: 'c1',
      cta_id: 'cta1',
      customer_action: 'book',
      prices: [],
    }),
    method: 'PUT',
  });
  expect(saved.status).toBe(200);
  return { postId: post.id, briefRevision: post.brief.revision + 1 };
}

async function generate(brandId: string, postId: string, revision: number, instructions?: string) {
  const response = await harness.requestBrand(
    brandId,
    `/posts/${postId}/captions`,
    postJson({ expected_brief_revision: revision, instructions }),
  );
  expect(response.status).toBe(202);
  return poll(
    async () =>
      captions.parse(
        await contractBody(
          await harness.requestBrand(brandId, `/posts/${postId}/captions`),
          200,
          'api-post-captions',
        ),
      ),
    ({ generation }) => generation !== null && !['queued', 'running'].includes(generation.state),
    10_000,
    100,
  );
}

beforeAll(async () => {
  await harness.start({}, { MOCK_AI_SLOW_DELAY_MS: '2200' });
  await harness.startWorker();
});
afterAll(async () => {
  try {
    await harness.stop();
  } finally {
    await pool.end();
  }
});

it('writes captions for a complete brief that cite only the facts sent', async () => {
  const brandId = await ingestionBrand(harness, 'Captions e2e brand');
  const statement = 'Our coaches hold national certificates.';
  await insertFact(db, {
    brandId,
    statement,
    type: 'credential',
    status: 'confirmed',
    publicUse: 'yes',
  });
  const { postId, briefRevision } = await postWithBrief(brandId);

  const { generation } = await generate(brandId, postId, briefRevision);
  expect(generation).toMatchObject({ state: 'succeeded', failure: null });
  const candidates = generation?.result?.candidates ?? [];
  expect(candidates).toHaveLength(3);
  const claims = candidates.flatMap((candidate) => candidate.claims);
  expect(claims.length).toBeGreaterThan(0);
  for (const claim of claims) expect(claim).toEqual({ text: statement, support: statement });

  const asked = await generate(brandId, postId, briefRevision, 'mock:clarifying_question');
  expect(asked.generation).toMatchObject({ state: 'succeeded', failure: null });
  expect(asked.generation?.result?.question).toEqual(expect.any(String));
  expect(asked.generation?.result?.candidates).toEqual([]);
});

it('records the duration and cost of a caption run and reports them per post (D-49)', async () => {
  const brandId = await ingestionBrand(harness, 'Usage e2e brand');
  const { postId, briefRevision } = await postWithBrief(brandId);
  expect((await generate(brandId, postId, briefRevision)).generation).toMatchObject({
    state: 'succeeded',
  });
  const [run] = await db.select().from(postCaptionRuns).where(eq(postCaptionRuns.postId, postId));
  const operationId = run?.operationId ?? '';
  const operation = await poll(
    async () => (await db.select().from(aiOperations).where(eq(aiOperations.id, operationId)))[0],
    (row) => row?.finishLoggedAt != null,
    10_000,
    100,
  );
  expect(typeof operation?.aiDurationMs).toBe('number');
  expect(operation?.firstStartedAt).toBeInstanceOf(Date);
  await poll(
    () => Promise.resolve(harness.workerLogs()),
    (logs) => logs.includes(operationId),
    5_000,
    100,
  );
  const line = harness
    .workerLogs()
    .split('\n')
    .find((text) => text.includes(operationId) && text.includes('AI operation finished'));
  expect(JSON.parse(line ?? '{}')).toMatchObject({
    brand_id: brandId,
    operation_id: operationId,
    state: 'succeeded',
    usage_reported: true,
    cost_complete: true,
    requests: 2,
    cost: { EGP: '0.0125' },
  });

  const { stdout } = await promisify(execFile)(
    process.execPath,
    ['dist/reports/ai-usage.js', '--brand', brandId, '--post', postId, '--json'],
    { env: process.env },
  );
  const report = z
    .object({
      total: z.object({
        operations: z.number(),
        cost: z.record(z.string(), z.string()),
        complete: z.boolean(),
      }),
      operations: z.array(z.object({ operationId: z.string(), postId: z.string().nullable() })),
    })
    .parse(JSON.parse(stdout));
  expect(report.total).toEqual(
    expect.objectContaining({ operations: 1, cost: { EGP: '0.0125' }, complete: true }),
  );
  expect(report.operations).toEqual([expect.objectContaining({ operationId, postId })]);
});

it('saves a candidate, rewrites its hook, applies an option and approves it', async () => {
  const brandId = await ingestionBrand(harness, 'Caption rewrite e2e brand');
  const fact = await insertFact(db, {
    brandId,
    statement: 'Our coaches hold national certificates.',
    type: 'credential',
    status: 'confirmed',
    publicUse: 'yes',
  });
  const { postId, briefRevision } = await postWithBrief(brandId);
  const { generation } = await generate(brandId, postId, briefRevision);
  const candidate = generation?.result?.candidates[0];
  if (!generation || !candidate) throw new Error('No candidate');

  const send = async (path: string, body: unknown, method = 'POST', status = 200) =>
    captions.parse(
      await contractBody(
        await harness.requestBrand(brandId, `/posts/${postId}${path}`, {
          ...postJson(body),
          method,
        }),
        status,
        'api-post-captions',
      ),
    );
  const hook = 'Start your week strong.';
  const saved = await send(
    '/caption',
    {
      expected_revision: 0,
      text: `${hook} ${candidate.caption}`,
      candidate: {
        operation_id: generation.operation_id,
        candidate_id: candidate.id,
      },
    },
    'PUT',
  );
  expect(saved.caption?.fact_ids).toEqual([fact.id]);

  const requested = await send(
    '/caption/rewrites',
    { expected_revision: 1, field_role: 'hook', current_text: hook, comment: 'Warmer, please.' },
    'POST',
    202,
  );
  const rewriteId = requested.rewrite?.id ?? '';
  const done = await poll(
    async () =>
      captions.parse(
        await contractBody(
          await harness.requestBrand(brandId, `/posts/${postId}/captions`),
          200,
          'api-post-captions',
        ),
      ),
    ({ rewrite }) => rewrite !== null && !['queued', 'running'].includes(rewrite.state),
    10_000,
    100,
  );
  expect(done.rewrite).toMatchObject({ state: 'succeeded', failure: null });
  const option = done.rewrite?.result?.options[0]?.text ?? '';
  expect(option.length).toBeGreaterThan(0);

  const applied = await send(`/caption/rewrites/${rewriteId}/apply`, {
    expected_revision: 1,
    option: 0,
  });
  expect(applied.caption).toMatchObject({
    revision: 2,
    text: `${option} ${candidate.caption}`,
    approved: false,
  });
  const approved = await send('/caption/approve', { expected_revision: 2 });
  expect(approved.caption).toMatchObject({ revision: 3, approved: true, fact_ids: [fact.id] });
});

const visualRun = z.object({
  generation: z.object({
    operation_id: z.uuid(),
    state: z.string(),
    stage: z.string().nullable(),
    failure: z.string().nullable(),
    proposal_state: z.string().nullable(),
    result: z
      .object({
        background_candidates: z.array(z.string()),
        needs_input: z.array(z.string()),
        poster_copy: z.unknown(),
      })
      .nullable(),
  }),
});
const draft = z.object({
  draft_revision: z.number(),
  document: z.looseObject({
    layers: z.array(z.looseObject({ props: z.record(z.string(), z.unknown()) })),
  }),
});
const assetsResponse = z.object({
  assets: z.array(z.looseObject({ asset_id: z.string(), download_url: z.url() })),
});

async function visualPost(brandId: string, caption: string, approved = true) {
  const { postId } = await postWithBrief(brandId);
  const request = (path: string, init?: RequestInit) =>
    harness.requestBrand(brandId, `/posts/${postId}${path}`, init);
  const saveCaption = (revision: number, text: string) =>
    request('/caption', { ...postJson({ expected_revision: revision, text }), method: 'PUT' });
  expect((await saveCaption(0, caption)).status).toBe(200);
  if (approved)
    expect((await request('/caption/approve', postJson({ expected_revision: 1 }))).status).toBe(
      200,
    );
  const read = async () =>
    visualRun.parse(
      await contractBody(await request('/design/generation'), 200, 'api-design-generation'),
    ).generation;
  const start = async (options = {}) =>
    visualRun.parse(
      await contractBody(
        await request('/design/generate', postJson(options)),
        202,
        'api-design-generation',
      ),
    ).generation;
  const settled = () =>
    poll(read, ({ state }) => !['queued', 'running'].includes(state), 10_000, 50);
  const design = async () =>
    draft.parse(await contractBody(await request('/design'), 200, 'api-design-draft'));
  return { request, saveCaption, read, start, settled, design };
}

async function uploadAsset(brandId: string, eligible = true) {
  const fileId = randomUUID();
  await db
    .insert(sourceFiles)
    .values({ brandId, id: fileId, name: 'Photo', kind: 'photo', currentRevision: 1 });
  await db.insert(sourceRevisions).values({
    brandId,
    fileId,
    revision: 1,
    originalFilename: 'image.png',
    mimeType: 'image/png',
    sizeBytes: 100,
    sha256: 'a'.repeat(64),
    uploadKey: randomUUID(),
    s3Key: randomUUID(),
    processingState: 'stored',
  });
  if (eligible)
    await db.insert(sourceUsageDecisions).values({
      brandId,
      fileId,
      sourceRevision: 1,
      revision: 1,
      decision: 'use_in_posts',
      rightsConfirmed: true,
      peoplePresent: false,
    });
  return `asset_${fileId}`;
}

describe('visual draft generation', () => {
  it('applies the first design, resolves its assets, and keeps the edited design on later generation', async () => {
    const brand = await ingestionBrand(harness, 'Visual draft brand');
    const foreign = await ingestionBrand(harness, 'Other visual draft brand');
    const visual = await visualPost(brand, 'Start your week strong.');
    await visual.start();
    const done = await visual.settled();
    expect(done).toMatchObject({ state: 'succeeded', proposal_state: 'applied', failure: null });
    expect(done.result?.poster_copy).toMatchObject({
      slots: { headline: { text: 'Start your week strong.' } },
    });
    const [first, second] = done.result?.background_candidates ?? [];
    if (!first || !second) throw new Error('Expected background candidates');
    const current = await visual.design();
    const [background, ...layers] = current.document.layers;
    expect(background?.props.asset_id).toBe(first);
    if (!background) throw new Error('Expected a background');
    const edited = await visual.request('/design/draft', {
      ...postJson({
        expected_revision: current.draft_revision,
        document: {
          ...current.document,
          layers: [{ ...background, props: { ...background.props, asset_id: second } }, ...layers],
        },
      }),
      method: 'PUT',
    });
    expect(edited.status).toBe(200);
    const saved = await visual.design();

    const uploaded = await uploadAsset(brand);
    const foreignAsset = await uploadAsset(foreign);
    const list = async (brandId: string) =>
      assetsResponse.parse(
        await contractBody(
          await harness.requestBrand(
            brandId,
            `/design-assets?ids=${[first, second, uploaded, foreignAsset, 'unknown'].join(',')}`,
          ),
          200,
          'api-design-assets',
        ),
      ).assets;
    expect(await list(brand)).toMatchObject([
      {
        asset_id: first,
        width: 1080,
        height: 1350,
        content_type: 'image/png',
      },
      { asset_id: second },
      { asset_id: uploaded, width: null, height: null, content_type: 'image/png' },
    ]);
    expect((await list(foreign)).map(({ asset_id }) => asset_id)).toEqual([foreignAsset]);

    await visual.start({ background_mode: 'asset', selected_asset_ids: [uploaded] });
    expect(await visual.settled()).toMatchObject({
      state: 'succeeded',
      proposal_state: 'available',
      result: { background_candidates: [] },
    });
    expect(await visual.design()).toEqual(saved);
  });

  it('requires approval and rejects ineligible and cross-brand selections', async () => {
    const brand = await ingestionBrand(harness, 'Required visual approval');
    const another = await ingestionBrand(harness, 'Foreign selection');
    const visual = await visualPost(brand, 'Book a trial.', false);
    expect(
      await contractBody(await visual.request('/design/generation'), 200, 'api-design-generation'),
    ).toEqual({ generation: null });
    expect((await visual.request('/design/generate', postJson({}))).status).toBe(409);
    expect(
      (await visual.request('/caption/approve', postJson({ expected_revision: 1 }))).status,
    ).toBe(200);
    for (const id of [await uploadAsset(brand, false), await uploadAsset(another)]) {
      const response = await visual.request(
        '/design/generate',
        postJson({ selected_asset_ids: [id] }),
      );
      expect(response.status).toBe(400);
    }
    const tooMany = Array.from({ length: 51 }, (_, i) => `asset_${String(i)}`).join(',');
    expect((await harness.requestBrand(brand, `/design-assets?ids=${tooMany}`)).status).toBe(400);
  });

  it('marks a result stale when its caption changes after submission', async () => {
    const brand = await ingestionBrand(harness, 'Stale visual draft');
    const visual = await visualPost(brand, 'Book a trial. mock:slow');
    await visual.start();
    await poll(visual.read, ({ stage }) => stage === 'checking', 5000, 30);
    expect((await visual.saveCaption(2, 'Book a consultation.')).status).toBe(200);
    expect(await visual.settled()).toMatchObject({
      state: 'succeeded',
      proposal_state: 'stale',
      result: null,
    });
    expect((await visual.request('/design')).status).toBe(404);
  });

  it.each(['foreign_asset', 'bad_key'])('rejects a mock result with %s', async (scenario) => {
    const brand = await ingestionBrand(harness, `Invalid visual result ${scenario}`);
    const another = await ingestionBrand(harness, `Foreign result asset ${scenario}`);
    const foreignAsset = await uploadAsset(another);
    const visual = await visualPost(brand, `Book a trial. mock:${scenario} ${foreignAsset}`);
    const run = await visual.start();
    expect(await visual.settled()).toMatchObject({ state: 'failed', proposal_state: null });
    expect(
      await db
        .select()
        .from(generatedAssets)
        .where(eq(generatedAssets.operationId, run.operation_id)),
    ).toEqual([]);
    expect((await visual.request('/design')).status).toBe(404);
  });

  it('reports mock needs input and cancels a running generation', async () => {
    const brand = await ingestionBrand(harness, 'Visual cancel and failure');
    const visual = await visualPost(brand, 'Book a trial. mock:slow');
    await visual.start();
    await poll(visual.read, ({ stage }) => stage === 'checking', 5000, 30);
    expect((await visual.request('/design/generate', postJson({}))).status).toBe(409);
    for (let i = 0; i < 2; i++) {
      const response = await visual.request('/design/generation/cancel', { method: 'POST' });
      const result = visualRun.parse(await contractBody(response, 200, 'api-design-generation'));
      expect(result.generation.state).toBe('cancelled');
    }
    expect((await visual.saveCaption(2, 'Book a trial. mock:needs_input')).status).toBe(200);
    expect(
      (await visual.request('/caption/approve', postJson({ expected_revision: 3 }))).status,
    ).toBe(200);
    await visual.start();
    expect(await visual.settled()).toMatchObject({
      state: 'failed',
      result: { needs_input: ['selected_asset_ids'], background_candidates: [] },
    });
    expect((await visual.request('/design')).status).toBe(404);
  });
});
