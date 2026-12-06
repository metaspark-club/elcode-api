import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { INestApplication } from '@nestjs/common';
import { and, asc, eq, sql } from 'drizzle-orm';
import type { Express } from 'express';
import request from 'supertest';
import { z } from 'zod';
import { createHttpApp } from '../src/bootstrap.js';
import { parseConfig } from '../src/config/config.js';
import { briefReferences } from '../src/content/brief.rules.js';
import { BrandsRepository } from '../src/db/brands.repository.js';
import { DATABASE } from '../src/db/db.js';
import type { Db } from '../src/db/db.js';
import { postBriefRevisions } from '../src/db/schema/posts.js';
import { strategyPackageVersions } from '../src/db/schema/strategy.js';
import type { PackageContent } from '../src/strategy/strategy-package.rules.js';
import { captureContractResponses } from './openapi-http.js';

const post = z.object({
  id: z.uuid(),
  brand_id: z.uuid(),
  name: z.string(),
  state: z.string(),
  brief: z.object({
    revision: z.number(),
    package_version: z.object({ id: z.uuid(), number: z.number() }),
    objective_id: z.string().nullable(),
    segment_id: z.string().nullable(),
    pillar_id: z.string().nullable(),
    campaign_id: z.string().nullable(),
    cta_id: z.string().nullable(),
    customer_action: z.string(),
    prices: z.array(z.object({ item: z.string(), amount: z.number(), currency: z.string() })),
    complete: z.boolean(),
    missing: z.array(z.string()),
  }),
});
const error = z.object({ error: z.object({ code: z.string(), message: z.string() }) });

/** A published version whose referenced lists hold the given row IDs. */
function packageContent(rows: Partial<Record<string, string[]>>): PackageContent {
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
          value: { [fieldKey]: (rows[fieldKey] ?? []).map((id) => ({ id, name: `Row ${id}` })) },
        })),
      },
    ],
  };
}

const v1Rows = {
  's4.objectives': ['o1'],
  's3.segments': ['a1', 'a2'],
  's7.pillars': ['p1'],
  's7.campaigns': ['c1'],
  's4.ctas': ['cta1'],
};
// Version 2 drops audience a2 and the campaign.
const v2Rows = { ...v1Rows, 's3.segments': ['a1'], 's7.campaigns': [] };

describe('posts and briefs against the real database', () => {
  let app: INestApplication<Server>;
  let db: Db;
  let brands: BrandsRepository;
  let validateResponses: () => void;
  const http = () => request(app.getHttpServer());

  async function brandWithVersions() {
    const brand = await brands.create({ name: 'Posts brand', slug: `posts-${randomUUID()}` });
    await db.insert(strategyPackageVersions).values([
      { brandId: brand.id, number: 1, content: packageContent(v1Rows) },
      { brandId: brand.id, number: 2, content: packageContent(v2Rows) },
    ]);
    return brand.id;
  }
  const createPost = async (brandId: string, packageVersion = 1) =>
    post.parse(
      (
        await http()
          .post(`/brands/${brandId}/posts`)
          .send({ name: 'Spring trial week', package_version: packageVersion })
          .expect(201)
      ).body,
    );
  const brief = (expected_revision: number, change: Record<string, unknown> = {}) => ({
    expected_revision,
    package_version: 1,
    objective_id: 'o1',
    segment_id: 'a2',
    pillar_id: 'p1',
    campaign_id: 'c1',
    cta_id: 'cta1',
    customer_action: 'book',
    prices: [],
    ...change,
  });
  const saveBrief = (brandId: string, postId: string, body: Record<string, unknown>) =>
    http().put(`/brands/${brandId}/posts/${postId}/brief`).send(body);
  const storedRevisions = (postId: string) =>
    db
      .select()
      .from(postBriefRevisions)
      .where(eq(postBriefRevisions.postId, postId))
      .orderBy(asc(postBriefRevisions.revision));
  async function setDefaultAction(action: string) {
    const current = z
      .object({ revision: z.number(), timezone: z.string() })
      .parse((await http().get('/settings').expect(200)).body);
    await http()
      .put('/settings')
      .send({
        expected_revision: current.revision,
        timezone: current.timezone,
        default_customer_action: action,
      })
      .expect(200);
  }

  beforeAll(async () => {
    app = await createHttpApp(parseConfig(process.env), { write: () => undefined });
    validateResponses = captureContractResponses(app.getHttpAdapter().getInstance() as Express);
    await app.init();
    db = app.get<Db>(DATABASE);
    brands = app.get(BrandsRepository);
  });
  afterAll(async () => {
    try {
      await setDefaultAction('message');
    } finally {
      await app.close();
      validateResponses();
    }
  });

  it('creates a drafting post with an empty brief and the default customer action', async () => {
    const brandId = await brandWithVersions();
    const created = await createPost(brandId, 2);
    expect(created).toMatchObject({
      brand_id: brandId,
      name: 'Spring trial week',
      state: 'drafting',
      brief: {
        revision: 1,
        package_version: { number: 2 },
        objective_id: null,
        segment_id: null,
        pillar_id: null,
        campaign_id: null,
        cta_id: null,
        customer_action: 'message',
        prices: [],
        complete: false,
        missing: ['objective_id', 'segment_id', 'pillar_id'],
      },
    });
    expect(
      post.parse((await http().get(`/brands/${brandId}/posts/${created.id}`).expect(200)).body),
    ).toEqual(created);
  });

  it('refuses an unknown or foreign package version and an invalid name', async () => {
    const brandId = await brandWithVersions();
    const other = await brandWithVersions();
    const [otherVersion] = await db
      .select()
      .from(strategyPackageVersions)
      .where(eq(strategyPackageVersions.brandId, other));
    expect(otherVersion).toBeDefined();
    await http()
      .post(`/brands/${brandId}/posts`)
      .send({ name: 'x', package_version: 3 })
      .expect(404);
    await http()
      .post(`/brands/${randomUUID()}/posts`)
      .send({ name: 'x', package_version: 1 })
      .expect(404);
    await http()
      .post(`/brands/${brandId}/posts`)
      .send({ name: ' ', package_version: 1 })
      .expect(400);
    await http()
      .post(`/brands/${brandId}/posts`)
      .send({ name: 'x', package_version: 1, state: 'approved' })
      .expect(400);
    expect(
      z
        .object({ posts: z.array(z.unknown()) })
        .parse((await http().get(`/brands/${brandId}/posts`).expect(200)).body).posts,
    ).toEqual([]);
  });

  it('saves a complete brief as a new revision and keeps the earlier one', async () => {
    const brandId = await brandWithVersions();
    const created = await createPost(brandId);
    const prices = [{ item: 'Trial class', amount: 15.5, currency: 'EUR' }];
    const saved = post.parse(
      (await saveBrief(brandId, created.id, brief(1, { prices })).expect(200)).body,
    );
    expect(saved.brief).toMatchObject({
      revision: 2,
      objective_id: 'o1',
      segment_id: 'a2',
      pillar_id: 'p1',
      campaign_id: 'c1',
      cta_id: 'cta1',
      customer_action: 'book',
      prices,
      complete: true,
      missing: [],
    });
    const stored = await storedRevisions(created.id);
    expect(stored.map((r) => [r.revision, r.segmentId, r.customerAction])).toEqual([
      [1, null, 'message'],
      [2, 'a2', 'book'],
    ]);

    const partial = post.parse(
      (
        await saveBrief(
          brandId,
          created.id,
          brief(2, { pillar_id: null, objective_id: null }),
        ).expect(200)
      ).body,
    );
    expect(partial.brief).toMatchObject({
      revision: 3,
      complete: false,
      missing: ['objective_id', 'pillar_id'],
    });
  });

  it('refuses a row that is not in the pinned version and saves nothing', async () => {
    const brandId = await brandWithVersions();
    const created = await createPost(brandId);
    const response = await saveBrief(
      brandId,
      created.id,
      brief(1, { segment_id: 'a9', cta_id: 'o1' }),
    ).expect(400);
    expect(error.parse(response.body).error).toEqual(
      expect.objectContaining({
        code: 'BRIEF_REFERENCE_NOT_FOUND',
        message: 'Not in package version 1: segment_id, cta_id',
      }),
    );
    expect(await storedRevisions(created.id)).toHaveLength(1);
  });

  it('moves the brief to a newer version only when its rows exist there', async () => {
    const brandId = await brandWithVersions();
    const created = await createPost(brandId);
    await saveBrief(brandId, created.id, brief(1)).expect(200);
    const refused = await saveBrief(brandId, created.id, brief(2, { package_version: 2 })).expect(
      400,
    );
    expect(error.parse(refused.body).error.message).toBe(
      'Not in package version 2: segment_id, campaign_id',
    );
    const moved = post.parse(
      (
        await saveBrief(
          brandId,
          created.id,
          brief(2, { package_version: 2, segment_id: 'a1', campaign_id: null }),
        ).expect(200)
      ).body,
    );
    expect(moved.brief).toMatchObject({
      revision: 3,
      package_version: { number: 2 },
      segment_id: 'a1',
      complete: true,
    });
    await saveBrief(brandId, created.id, brief(3, { package_version: 9 })).expect(404);
  });

  it('refuses a stale expected revision and saves nothing', async () => {
    const brandId = await brandWithVersions();
    const created = await createPost(brandId);
    await saveBrief(brandId, created.id, brief(1)).expect(200);
    const stale = await saveBrief(
      brandId,
      created.id,
      brief(1, { customer_action: 'call' }),
    ).expect(409);
    expect(error.parse(stale.body).error.code).toBe('REVISION_CONFLICT');
    expect(await storedRevisions(created.id)).toHaveLength(2);
  });

  it('lets only one of two concurrent saves of the same revision win', async () => {
    const brandId = await brandWithVersions();
    const created = await createPost(brandId);
    const results = await Promise.all([
      saveBrief(brandId, created.id, brief(1, { customer_action: 'call' })),
      saveBrief(brandId, created.id, brief(1, { customer_action: 'visit' })),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await storedRevisions(created.id)).toHaveLength(2);
  });

  it.each([
    ['a bad currency', { prices: [{ item: 'x', amount: 1, currency: 'eur' }] }],
    ['a zero amount', { prices: [{ item: 'x', amount: 0, currency: 'EUR' }] }],
    [
      '21 prices',
      { prices: Array.from({ length: 21 }, () => ({ item: 'x', amount: 1, currency: 'EUR' })) },
    ],
    ['an extra field', { language: 'en' }],
  ])('refuses %s with 400 and saves nothing', async (_label, change) => {
    const brandId = await brandWithVersions();
    const created = await createPost(brandId);
    await saveBrief(brandId, created.id, brief(1, change)).expect(400);
    expect(await storedRevisions(created.id)).toHaveLength(1);
  });

  it('copies the Settings default only into new posts', async () => {
    const brandId = await brandWithVersions();
    const before = await createPost(brandId);
    await setDefaultAction('visit');
    try {
      const after = await createPost(brandId);
      expect(after.brief.customer_action).toBe('visit');
      const unchanged = post.parse(
        (await http().get(`/brands/${brandId}/posts/${before.id}`).expect(200)).body,
      );
      expect(unchanged.brief).toMatchObject({ revision: 1, customer_action: 'message' });
    } finally {
      await setDefaultAction('message');
    }
  });

  it("never shows or changes another brand's post", async () => {
    const brandId = await brandWithVersions();
    const otherId = await brandWithVersions();
    const created = await createPost(brandId);
    await http().get(`/brands/${otherId}/posts/${created.id}`).expect(404);
    await saveBrief(otherId, created.id, brief(1)).expect(404);
    expect(
      z
        .object({ posts: z.array(z.unknown()) })
        .parse((await http().get(`/brands/${otherId}/posts`).expect(200)).body).posts,
    ).toEqual([]);
    const rows = await db
      .select()
      .from(postBriefRevisions)
      .where(
        and(eq(postBriefRevisions.postId, created.id), eq(postBriefRevisions.brandId, otherId)),
      );
    expect(rows).toEqual([]);
  });

  it('the database refuses to change, delete or truncate a brief revision', async () => {
    const brandId = await brandWithVersions();
    const created = await createPost(brandId);
    const scope = eq(postBriefRevisions.postId, created.id);
    const immutable = (error: unknown) =>
      z
        .object({
          cause: z.object({
            code: z.literal('55000'),
            message: z.literal('post_brief_revisions rows are immutable history'),
          }),
        })
        .safeParse(error).success;
    const attempts = [
      () => db.update(postBriefRevisions).set({ customerAction: 'call' }).where(scope),
      () => db.delete(postBriefRevisions).where(scope),
      () => db.execute(sql`TRUNCATE post_brief_revisions`),
    ];
    for (const attempt of attempts) {
      let caught: unknown;
      try {
        await attempt();
      } catch (error) {
        caught = error;
      }
      expect(immutable(caught)).toBe(true);
    }
    const stored = await storedRevisions(created.id);
    expect(stored.map((r) => r.customerAction)).toEqual(['message']);
  });

  it('saves and approves an exact caption, and a brief change cancels the approval', async () => {
    const brandId = await brandWithVersions();
    const other = await brandWithVersions();
    const created = await createPost(brandId);
    await saveBrief(brandId, created.id, brief(1)).expect(200);
    const base = `/brands/${brandId}/posts/${created.id}`;
    const caption = z.object({
      caption: z.object({ revision: z.number(), text: z.string(), approved: z.boolean() }),
    });
    const save = (expected_revision: number, text: string) =>
      http().put(`${base}/caption`).send({ expected_revision, text });
    const approve = (expected_revision: number) =>
      http().post(`${base}/caption/approve`).send({ expected_revision });

    await save(0, 'Book a trial.').expect(200);
    await save(0, 'A stale write.').expect(409);
    expect(caption.parse((await approve(1).expect(200)).body).caption).toEqual({
      revision: 2,
      text: 'Book a trial.',
      approved: true,
    });
    expect(
      caption.parse((await save(2, 'Book a free trial.').expect(200)).body).caption.approved,
    ).toBe(false);
    await approve(3).expect(200);

    await saveBrief(brandId, created.id, brief(2, { customer_action: 'call' })).expect(200);
    expect(
      caption.parse((await http().get(`${base}/captions`).expect(200)).body).caption.approved,
    ).toBe(false);
    expect(error.parse((await approve(4).expect(409)).body).error.code).toBe('BRIEF_CHANGED');

    await http().get(`/brands/${other}/posts/${created.id}/captions`).expect(404);
    await http()
      .put(`/brands/${other}/posts/${created.id}/caption`)
      .send({ expected_revision: 4, text: 'Another brand.' })
      .expect(404);
  });

  it('starts one caption run at a time, only for a complete saved brief', async () => {
    const brandId = await brandWithVersions();
    const created = await createPost(brandId);
    const generate = (expected_brief_revision: number) =>
      http()
        .post(`/brands/${brandId}/posts/${created.id}/captions`)
        .send({ expected_brief_revision });
    expect(error.parse((await generate(1).expect(400)).body).error.code).toBe('BRIEF_INCOMPLETE');
    await saveBrief(brandId, created.id, brief(1)).expect(200);
    await generate(1).expect(409);
    const started = z.object({ generation: z.object({ state: z.string() }) });
    expect(started.parse((await generate(2).expect(202)).body).generation.state).toBe('queued');
    expect(error.parse((await generate(2).expect(409)).body).error.code).toBe(
      'CAPTIONS_IN_PROGRESS',
    );
  });

  it('lists the most recently changed post first', async () => {
    const brandId = await brandWithVersions();
    const first = await createPost(brandId);
    const second = await createPost(brandId);
    await saveBrief(brandId, first.id, brief(1)).expect(200);
    const list = z
      .object({ posts: z.array(post) })
      .parse((await http().get(`/brands/${brandId}/posts`).expect(200)).body);
    expect(list.posts.map((p) => p.id)).toEqual([first.id, second.id]);
  });
});
