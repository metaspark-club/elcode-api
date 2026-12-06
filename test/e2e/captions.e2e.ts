import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { z } from 'zod';
import { briefReferences } from '../../src/content/brief.rules.js';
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
  await harness.start();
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
