import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { INestApplication } from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';
import type { Express } from 'express';
import request from 'supertest';
import { z } from 'zod';
import { createHttpApp } from '../src/bootstrap.js';
import { parseConfig } from '../src/config/config.js';
import { BrandsRepository } from '../src/db/brands.repository.js';
import { DATABASE } from '../src/db/db.js';
import type { Db } from '../src/db/db.js';
import { facts } from '../src/db/schema/facts.js';
import { sourceFiles, sourceRevisions } from '../src/db/schema/sources.js';
import {
  strategyAnswerRevisions,
  strategyPackageVersions,
  strategySectionReviews,
} from '../src/db/schema/strategy.js';
import { strategySections } from '../src/strategy/question-catalog.js';
import type { AnswerValue, Section } from '../src/strategy/question-fields.js';
import { captureContractResponses } from './openapi-http.js';

const revisionsSchema = z.record(z.string(), z.number());
const reviewSchema = z.object({ review_id: z.uuid(), answer_revisions: revisionsSchema });
const versionSchema = z.object({
  id: z.uuid(),
  number: z.number(),
  published_at: z.string(),
  gaps: z.array(z.string()),
  facts: z.array(z.unknown()),
  sections: z.array(
    z.object({
      section_id: z.string(),
      review: z
        .object({ review_id: z.uuid(), with_gaps: z.boolean(), reviewed_at: z.string() })
        .nullable(),
      questions: z.array(
        z.object({
          question_id: z.string(),
          revision: z.number(),
          state: z.string(),
          value: z.record(z.string(), z.unknown()),
        }),
      ),
    }),
  ),
});
const packageSchema = z.object({
  sections: z.array(
    z.object({
      section_id: z.string(),
      status: z.string(),
      review_id: z.string().nullable(),
      reviewed_at: z.string().nullable(),
    }),
  ),
  basics_complete: z.boolean(),
  latest_version: z
    .object({ id: z.string(), number: z.number(), published_at: z.string() })
    .nullable(),
  draft_changed: z.boolean(),
  can_publish: z.boolean(),
  blockers: z.array(z.object({ code: z.string() }).loose()),
});
function section(id: string): Section {
  const s = strategySections.find((s) => s.id === id);
  if (!s) throw new Error('Missing section');
  return s;
}
const pins = (s: Section, revision = 1) =>
  Object.fromEntries(s.questions.map((q) => [q.id, revision]));

describe('strategy review and publishing against the real database', () => {
  let app: INestApplication<Server>;
  let db: Db;
  let brands: BrandsRepository;
  let validateResponses: () => void;
  const path = (id: string) => `/brands/${id}/strategy`;
  const download = (id: string) => request(app.getHttpServer()).get(`${path(id)}/export.md`);
  const createBrand = () =>
    brands.create({ name: 'Review brand', slug: `package-${randomUUID()}` });
  const review = (id: string, sectionId = 's1', revisions = pins(section(sectionId))) =>
    request(app.getHttpServer())
      .post(`${path(id)}/sections/${sectionId}/review`)
      .send({ answer_revisions: revisions });
  const publish = (id: string, expected_version = 0) =>
    request(app.getHttpServer())
      .post(`${path(id)}/versions`)
      .send({ expected_version });
  const save = (
    id: string,
    questionId: string,
    expected_revision = 0,
    value: AnswerValue = {},
    decide_later = true,
  ) =>
    request(app.getHttpServer())
      .put(`${path(id)}/answers/${questionId}`)
      .send({ expected_revision, value, decide_later })
      .expect(200);
  async function fillSection(id: string, s: Section) {
    for (const q of s.questions) {
      const value =
        q.id === 'B1'
          ? { 'p.name.display': 'Published brand' }
          : q.id === '1.1'
            ? { 's1.category.name': 'Fitness' }
            : {};
      await save(id, q.id, 0, value, q.id !== 'B1' && q.id !== '1.1');
    }
  }
  async function prepare(id: string) {
    for (const s of strategySections) {
      await fillSection(id, s);
      if (s.id !== 'basics') await review(id, s.id).expect(200);
    }
  }
  beforeAll(async () => {
    app = await createHttpApp(parseConfig(process.env), { write: () => undefined });
    validateResponses = captureContractResponses(app.getHttpAdapter().getInstance() as Express);
    await app.init();
    db = app.get<Db>(DATABASE);
    brands = app.get(BrandsRepository);
  });
  afterAll(async () => {
    await app.close();
    validateResponses();
  });

  it('reports every section not ready for a new brand, with blockers and no version', async () => {
    const brand = await createBrand();
    const response = await request(app.getHttpServer())
      .get(`${path(brand.id)}/package`)
      .expect(200);
    expect(response.body).toEqual({
      sections: strategySections
        .filter((s) => s.id !== 'basics')
        .map((s) => ({
          section_id: s.id,
          status: 'not_ready',
          review_id: null,
          reviewed_at: null,
        })),
      basics_complete: false,
      latest_version: null,
      draft_changed: true,
      can_publish: false,
      blockers: [
        ...section('basics').questions.map((q) => ({
          code: 'BASICS_INCOMPLETE',
          question_id: q.id,
        })),
        ...strategySections
          .filter((s) => s.id !== 'basics')
          .map((s) => ({ code: 'SECTION_NOT_REVIEWED', section_id: s.id })),
      ],
    });
    expect(
      (
        await request(app.getHttpServer())
          .get(`${path(brand.id)}/versions`)
          .expect(200)
      ).body,
    ).toEqual({ versions: [] });
  });
  it('rejects a review of an unknown brand, unknown section or basics with 404', async () => {
    const brand = await createBrand();
    for (const [id, sectionId, message] of [
      [randomUUID(), 's1', 'Brand not found'],
      [randomUUID(), 'basics', 'Brand not found'],
      ['bad', 's1', 'Brand not found'],
      [brand.id, 'basics', 'Section not found'],
      [brand.id, 's8', 'Section not found'],
      [brand.id, 'x'.repeat(17), 'Section not found'],
    ]) {
      const response = await request(app.getHttpServer())
        .post(`${path(id ?? '')}/sections/${sectionId ?? ''}/review`)
        .send({ answer_revisions: {} })
        .expect(404);
      expect(response.body).toMatchObject({ error: { code: 'NOT_FOUND', message } });
    }
  });
  it('rejects a review whose keys are not the section questions or whose body is invalid with 400', async () => {
    const brand = await createBrand();
    const missing = pins(section('s1'));
    delete missing['1.1'];
    for (const body of [
      { answer_revisions: missing },
      { answer_revisions: { ...pins(section('s1')), extra: 1 } },
      {},
      { answer_revisions: { '1.1': -1 } },
      { answer_revisions: { '1.1': 1.5 } },
      { answer_revisions: {}, extra: true },
    ]) {
      const response = await request(app.getHttpServer())
        .post(`${path(brand.id)}/sections/s1/review`)
        .send(body)
        .expect(400);
      expect(response.body).toMatchObject({
        error: { code: 'BAD_REQUEST', message: 'Invalid review' },
      });
    }
  });
  it('rejects a review with stale revisions with 409 REVISION_CONFLICT', async () => {
    const brand = await createBrand();
    await fillSection(brand.id, section('s1'));
    const response = await review(brand.id, 's1', { ...pins(section('s1')), '1.1': 0 }).expect(409);
    expect(response.body).toMatchObject({
      error: { code: 'REVISION_CONFLICT', message: 'The section has changed since it was loaded.' },
    });
  });
  it('rejects a review of a section with an empty, suggested or conflict question with 409 SECTION_NOT_READY', async () => {
    const brand = await createBrand();
    let response = await review(brand.id, 's1', pins(section('s1'), 0)).expect(409);
    expect(response.body).toMatchObject({
      error: {
        code: 'SECTION_NOT_READY',
        message: 'Every question must be answered or deferred before review.',
      },
    });
    await fillSection(brand.id, section('s1'));
    for (const [revision, state] of [
      [2, 'suggested'],
      [3, 'conflict'],
    ] as const) {
      await db
        .insert(strategyAnswerRevisions)
        .values({ brandId: brand.id, questionId: '1.1', revision, state, value: {} });
      response = await review(brand.id, 's1', { ...pins(section('s1')), '1.1': revision }).expect(
        409,
      );
      expect(response.body).toMatchObject({ error: { code: 'SECTION_NOT_READY' } });
    }
  });
  it('marks a section reviewed with gaps, and a later save makes it ready again while other sections stay reviewed', async () => {
    const brand = await createBrand();
    for (const id of ['s1', 's2']) {
      await fillSection(brand.id, section(id));
      await review(brand.id, id).expect(200);
    }
    let response = await request(app.getHttpServer())
      .get(`${path(brand.id)}/package`)
      .expect(200);
    expect(
      packageSchema
        .parse(response.body)
        .sections.slice(0, 2)
        .map((s) => s.status),
    ).toEqual(['reviewed_with_gaps', 'reviewed_with_gaps']);
    await save(brand.id, '1.1', 1, { 's1.category.name': 'Updated' }, false);
    response = await request(app.getHttpServer())
      .get(`${path(brand.id)}/package`)
      .expect(200);
    expect(packageSchema.parse(response.body).sections.slice(0, 2)).toMatchObject([
      { status: 'ready', review_id: null, reviewed_at: null },
      { status: 'reviewed_with_gaps' },
    ]);
  });
  it('reviewing an already current section returns the same review without a new row', async () => {
    const brand = await createBrand();
    await fillSection(brand.id, section('s1'));
    const first = await review(brand.id).expect(200);
    const again = await review(brand.id).expect(200);
    expect(again.body).toEqual(first.body);
    const rows = await db
      .select()
      .from(strategySectionReviews)
      .where(eq(strategySectionReviews.brandId, brand.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe(reviewSchema.parse(first.body).review_id);
  });
  it('blocks publishing until all seven sections are reviewed and basics are not empty', async () => {
    const brand = await createBrand();
    let response = await publish(brand.id).expect(409);
    expect(response.body).toMatchObject({
      error: { code: 'PUBLISH_BLOCKED', message: 'The package is not ready to publish.' },
    });
    for (const s of strategySections.filter((s) => s.id !== 'basics')) {
      await fillSection(brand.id, s);
      await review(brand.id, s.id).expect(200);
    }
    response = await publish(brand.id).expect(409);
    expect(response.body).toMatchObject({ error: { code: 'PUBLISH_BLOCKED' } });
    await fillSection(brand.id, section('basics'));
    await save(brand.id, '1.1', 1);
    response = await publish(brand.id).expect(409);
    expect(response.body).toMatchObject({ error: { code: 'PUBLISH_BLOCKED' } });
  });
  it('publishes v1 with frozen answers, reviews and gaps; history and GET v1 return it', async () => {
    const brand = await createBrand();
    await prepare(brand.id);
    const status = await request(app.getHttpServer())
      .get(`${path(brand.id)}/package`)
      .expect(200);
    expect(packageSchema.parse(status.body)).toMatchObject({
      basics_complete: true,
      can_publish: true,
      blockers: [],
      draft_changed: true,
    });
    const response = await publish(brand.id).expect(201);
    const version = versionSchema.parse(response.body);
    expect(version.number).toBe(1);
    expect(response.body).not.toHaveProperty('schema_version');
    expect(version.sections.map((s) => s.section_id)).toEqual(strategySections.map((s) => s.id));
    expect(version.sections[0]?.review).toBeNull();
    expect(version.sections[1]?.review).toMatchObject({ with_gaps: true });
    for (const reviewed of packageSchema.parse(status.body).sections) {
      expect(version.sections.find((s) => s.section_id === reviewed.section_id)?.review).toEqual({
        review_id: reviewed.review_id,
        reviewed_at: reviewed.reviewed_at,
        with_gaps: reviewed.status === 'reviewed_with_gaps',
      });
    }
    expect(version.sections.flatMap((s) => s.questions)).toEqual(
      strategySections.flatMap((s) =>
        s.questions.map((q) => ({
          question_id: q.id,
          revision: 1,
          state: q.id === 'B1' || q.id === '1.1' ? 'answered' : 'decide_later',
          value:
            q.id === 'B1'
              ? { 'p.name.display': 'Published brand' }
              : q.id === '1.1'
                ? { 's1.category.name': 'Fitness' }
                : {},
        })),
      ),
    );
    expect(version.gaps).toEqual(
      strategySections.flatMap((s) =>
        s.questions.filter((q) => q.id !== 'B1' && q.id !== '1.1').map((q) => q.id),
      ),
    );
    expect(
      (
        await request(app.getHttpServer())
          .get(`${path(brand.id)}/versions/1`)
          .expect(200)
      ).body,
    ).toEqual(response.body);
    expect(
      (
        await request(app.getHttpServer())
          .get(`${path(brand.id)}/versions`)
          .expect(200)
      ).body,
    ).toEqual({
      versions: [
        {
          id: version.id,
          number: 1,
          published_at: version.published_at,
          gap_count: version.gaps.length,
        },
      ],
    });
    const after = await request(app.getHttpServer())
      .get(`${path(brand.id)}/package`)
      .expect(200);
    expect(packageSchema.parse(after.body)).toMatchObject({
      latest_version: { id: version.id, number: 1 },
      draft_changed: false,
      can_publish: false,
      blockers: [{ code: 'NO_CHANGES' }],
    });
    const stored = await db
      .select()
      .from(strategyPackageVersions)
      .where(eq(strategyPackageVersions.brandId, brand.id));
    expect(stored[0]?.content.schema_version).toBe(1);
  });
  it('rejects a second publish without changes and a stale expected_version', async () => {
    const brand = await createBrand();
    await prepare(brand.id);
    await publish(brand.id).expect(201);
    expect((await publish(brand.id, 1).expect(409)).body).toMatchObject({
      error: {
        code: 'NOTHING_TO_PUBLISH',
        message: 'Nothing has changed since the latest version.',
      },
    });
    expect((await publish(brand.id, 0).expect(409)).body).toMatchObject({
      error: { code: 'VERSION_CONFLICT', message: 'A newer version has been published.' },
    });
  });
  it('an answer saved after publishing leaves v1 unchanged, marks the draft changed, and v2 publishes after re-review', async () => {
    const brand = await createBrand();
    await prepare(brand.id);
    const v1 = await publish(brand.id).expect(201);
    await save(brand.id, '1.1', 1, { 's1.category.name': 'New category' }, false);
    const status = await request(app.getHttpServer())
      .get(`${path(brand.id)}/package`)
      .expect(200);
    expect(packageSchema.parse(status.body)).toMatchObject({
      draft_changed: true,
      can_publish: false,
    });
    await publish(brand.id, 1).expect(409);
    await review(brand.id, 's1', { ...pins(section('s1')), '1.1': 2 }).expect(200);
    const v2 = versionSchema.parse((await publish(brand.id, 1).expect(201)).body);
    expect(v2.number).toBe(2);
    expect(v2.sections[1]?.questions[0]).toMatchObject({
      revision: 2,
      value: { 's1.category.name': 'New category' },
    });
    expect(
      (
        await request(app.getHttpServer())
          .get(`${path(brand.id)}/versions/1`)
          .expect(200)
      ).body,
    ).toEqual(v1.body);
    const history = z.object({ versions: z.array(z.object({ number: z.number() })) }).parse(
      (
        await request(app.getHttpServer())
          .get(`${path(brand.id)}/versions`)
          .expect(200)
      ).body,
    );
    expect(history.versions.map((v) => v.number)).toEqual([2, 1]);
  });
  it('two simultaneous publishes create exactly one version', async () => {
    const brand = await createBrand();
    await prepare(brand.id);
    const responses = await Promise.all([publish(brand.id), publish(brand.id)]);
    expect(responses.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(responses.find((r) => r.status === 409)?.body).toMatchObject({
      error: { code: 'VERSION_CONFLICT' },
    });
    expect(
      await db
        .select()
        .from(strategyPackageVersions)
        .where(eq(strategyPackageVersions.brandId, brand.id)),
    ).toHaveLength(1);
  });
  it('the database rejects updating or deleting a published version', async () => {
    const brand = await createBrand();
    await prepare(brand.id);
    await publish(brand.id).expect(201);
    const scope = and(
      eq(strategyPackageVersions.brandId, brand.id),
      eq(strategyPackageVersions.number, 1),
    );
    const rejected = (error: unknown) => {
      const cause = z
        .object({
          cause: z.object({
            code: z.literal('55000'),
            message: z.literal('Published strategy package versions are immutable'),
          }),
        })
        .safeParse(error);
      return cause.success;
    };
    try {
      await db.update(strategyPackageVersions).set({ number: 2 }).where(scope);
      throw new Error('Update succeeded');
    } catch (error) {
      expect(rejected(error)).toBe(true);
    }
    try {
      await db.delete(strategyPackageVersions).where(scope);
      throw new Error('Delete succeeded');
    } catch (error) {
      expect(rejected(error)).toBe(true);
    }
    try {
      await db.execute(sql`TRUNCATE strategy_package_versions`);
      throw new Error('Truncate succeeded');
    } catch (error) {
      expect(rejected(error)).toBe(true);
    }
    expect(await db.select().from(strategyPackageVersions).where(scope)).toHaveLength(1);
  });
  it('freezes confirmed facts in the same immutable version as the answers', async () => {
    const { id: brand } = await createBrand();
    const { id: other } = await createBrand();
    await prepare(brand);

    const http = () => request(app.getHttpServer());
    const factsPath = (owner: string) => `/brands/${owner}/facts`;
    const addDraft = async (owner: string, statement: string) => {
      const response = await http()
        .post(factsPath(owner))
        .send({ statement, type: 'offer' })
        .expect(201);
      return z.object({ id: z.uuid() }).parse(response.body).id;
    };
    function snapshotFact(body: unknown) {
      const { in_conflict, ...fact } = z.looseObject({ in_conflict: z.literal(false) }).parse(body);
      expect(in_conflict).toBe(false);
      return fact;
    }
    const confirm = async (owner: string, id: string, usage: object) => {
      const response = await http()
        .post(`${factsPath(owner)}/${id}/confirm`)
        .send({ expected_revision: 1, ...usage })
        .expect(200);
      return snapshotFact(response.body);
    };
    const internalId = await addDraft(brand, 'Private staff policy');
    const internal = await confirm(brand, internalId, { public_use: 'internal' });
    const conditional = await confirm(brand, await addDraft(brand, 'Past trial offer'), {
      public_use: 'conditional',
      condition: 'Available during staffed hours',
      valid_from: '2020-01-01',
      valid_to: '2020-01-31',
    });
    const publicFact = await confirm(brand, await addDraft(brand, 'Current trial offer'), {
      public_use: 'yes',
    });
    await addDraft(brand, 'Still a draft');
    await confirm(other, await addDraft(other, 'Another brand offer'), { public_use: 'yes' });

    const v1 = versionSchema.parse((await publish(brand).expect(201)).body);
    expect(v1.facts).toEqual([internal, conditional, publicFact]);
    const scope = and(
      eq(strategyPackageVersions.brandId, brand),
      eq(strategyPackageVersions.number, 1),
    );
    const [stored] = await db.select().from(strategyPackageVersions).where(scope);
    expect(stored?.content.facts).toEqual(v1.facts);

    const changed = await http()
      .patch(`${factsPath(brand)}/${internalId}`)
      .send({ expected_revision: 2, statement: 'Updated staff policy', public_use: 'yes' })
      .expect(200);
    const status = () =>
      http()
        .get(`${path(brand)}/package`)
        .expect(200);
    expect((await status()).body).toMatchObject({
      draft_changed: true,
      can_publish: true,
      blockers: [],
    });
    const v2 = versionSchema.parse((await publish(brand, 1).expect(201)).body);
    expect(v2.facts).toEqual([snapshotFact(changed.body), conditional, publicFact]);
    expect((await status()).body).toMatchObject({
      draft_changed: false,
      can_publish: false,
      blockers: [{ code: 'NO_CHANGES' }],
    });

    const immutable = {
      cause: { code: '55000', message: 'Published strategy package versions are immutable' },
    };
    await expect(
      db
        .update(strategyPackageVersions)
        .set({
          content: sql`jsonb_set(${strategyPackageVersions.content}, '{facts,0,statement}', '"tampered"')`,
        })
        .where(scope),
    ).rejects.toMatchObject(immutable);
    await expect(
      db
        .update(strategyPackageVersions)
        .set({ content: sql`${strategyPackageVersions.content} #- '{facts,0}'` })
        .where(scope),
    ).rejects.toMatchObject(immutable);
    await expect(db.delete(strategyPackageVersions).where(scope)).rejects.toMatchObject(immutable);
    expect(
      (
        await http()
          .get(`${path(brand)}/versions/1`)
          .expect(200)
      ).body,
    ).toEqual(v1);
  });

  it('reads older versions without fact snapshots as having no facts', async () => {
    const { id: brand } = await createBrand();
    await prepare(brand);
    await publish(brand).expect(201);
    const [row] = await db
      .select()
      .from(strategyPackageVersions)
      .where(eq(strategyPackageVersions.brandId, brand));
    if (!row) throw new Error('Missing published version');
    const { schema_version, sections, gaps } = row.content;
    await db.insert(strategyPackageVersions).values({
      brandId: brand,
      number: 2,
      content: { schema_version, sections, gaps },
    });
    const http = () => request(app.getHttpServer());
    const version = await http()
      .get(`${path(brand)}/versions/2`)
      .expect(200);
    expect(versionSchema.parse(version.body).facts).toEqual([]);
    expect((await download(brand).expect(200)).text).toContain('No confirmed facts.');
    const status = await http()
      .get(`${path(brand)}/package`)
      .expect(200);
    expect(status.body).toMatchObject({ draft_changed: false, blockers: [{ code: 'NO_CHANGES' }] });
  });

  it('downloads the draft with current reviews and rejects empty or unknown brands', async () => {
    const { id } = await createBrand();
    for (const unknown of [randomUUID(), 'bad']) {
      const response = await download(unknown).expect(404);
      expect(response.body).toMatchObject({ error: { code: 'NOT_FOUND' } });
      expect(response.headers['content-disposition']).toBeUndefined();
    }
    const empty = await download(id).expect(409);
    expect(empty.body).toMatchObject({ error: { code: 'NOTHING_TO_EXPORT' } });
    expect(empty.headers['content-disposition']).toBeUndefined();
    await save(id, 'B3', 0, { 'p.offer.items': [{ id: 'blank', name: '  ' }] });
    await download(id).expect(409);
    await fillSection(id, section('s1'));
    await review(id).expect(200);
    const draft = await download(id)
      .expect(200)
      .expect('Content-Type', 'text/markdown; charset=utf-8')
      .expect('Content-Disposition', 'attachment; filename="brand-strategy.md"');
    expect(draft.text).toContain('> **Draft, not published**');
    expect(draft.text).toContain('**Review:** Reviewed with gaps');
    expect(draft.text).toContain('**Category:** Fitness');
    await save(id, '1.1', 1, { 's1.category.name': 'New category' }, false);
    const edited = await download(id).expect(200);
    expect(edited.text).toContain(
      '## 1. Market and competitor research\n\n**Review:** Not reviewed',
    );
    expect(edited.text).toContain('New category');
  });

  it('exports the latest publication and excludes later draft and other-brand content', async () => {
    const { id } = await createBrand();
    const { id: other } = await createBrand();
    await prepare(id);
    const first = versionSchema.parse((await publish(id).expect(201)).body);
    await save(id, '1.1', 1, { 's1.category.name': 'Second version category' }, false);
    await review(id, 's1', { ...pins(section('s1')), '1.1': 2 }).expect(200);
    const second = versionSchema.parse((await publish(id, first.number).expect(201)).body);
    await save(id, '1.1', 2, { 's1.category.name': 'Unpublished category' }, false);
    await save(other, 'B1', 0, { 'p.name.display': 'Other workspace name' }, false);
    const exported = await download(id).expect(200);
    expect(exported.text).toContain('**Version:** 2');
    expect(exported.text).toContain(`**Published:** ${second.published_at}`);
    expect(exported.text).toContain('Second version category');
    expect(exported.text).not.toMatch(
      /Draft, not published|Unpublished category|Other workspace name/,
    );
    const otherDraft = await download(other).expect(200);
    expect(otherDraft.text).toContain('Other workspace name');
    expect(otherDraft.text).not.toContain('Second version category');
  });

  it('uses frozen fact locators and resolves only same-brand source revisions', async () => {
    const { id } = await createBrand();
    const { id: other } = await createBrand();
    await prepare(id);
    const addSource = async (brandId: string, filename: string) => {
      const fileId = randomUUID();
      const revisionId = randomUUID();
      await db.insert(sourceFiles).values({
        id: fileId,
        brandId,
        name: filename,
        kind: 'document',
        currentRevision: 1,
      });
      await db.insert(sourceRevisions).values([
        {
          id: revisionId,
          brandId,
          fileId,
          revision: 1,
          originalFilename: filename,
          sizeBytes: 42,
          mimeType: 'application/pdf',
          sha256: 'a'.repeat(64),
          uploadKey: 'private-upload-' + fileId,
          s3Key: 'private-s3-' + fileId,
          processingState: 'stored',
        },
        {
          brandId,
          fileId,
          revision: 2,
          originalFilename: 'new-' + filename,
          sizeBytes: 42,
          mimeType: 'application/pdf',
          sha256: 'b'.repeat(64),
          uploadKey: 'private-new-upload-' + fileId,
          s3Key: 'private-new-s3-' + fileId,
          processingState: 'stored',
        },
      ]);
      return { fileId, revisionId };
    };
    const source = await addSource(id, 'programme.pdf');
    const otherSource = await addSource(other, 'other-programme.pdf');
    const [confirmed] = await db
      .insert(facts)
      .values([
        {
          brandId: id,
          statement: 'Weekly coaching is available.',
          type: 'offer',
          status: 'confirmed',
          publicUse: 'yes',
          sourceLocator: {
            source_revision_id: source.revisionId,
            page: 2,
            quote: 'We offer weekly coaching.',
          },
        },
        {
          brandId: id,
          statement: 'Teams can book a consultation.',
          type: 'offer',
          status: 'confirmed',
          publicUse: 'internal',
          sourceLocator: {
            source_revision_id: otherSource.revisionId,
            page: 3,
            quote: 'Other programme quote.',
          },
        },
        { brandId: other, statement: 'Other workspace fact.', type: 'offer', status: 'confirmed' },
        { brandId: id, statement: 'Unconfirmed claim.', type: 'offer' },
      ])
      .returning();
    if (!confirmed) throw new Error('Missing fact fixture');
    const verifyFactAndSource = (output: string) => {
      expect(output).toContain('Weekly coaching is available.');
      expect(output).toContain(confirmed.id);
      expect(output).toContain('**Source:** programme.pdf, version 1');
      expect(output).toContain('**Page:** 2');
      expect(output).toContain('> We offer weekly coaching.');
      expect(output).not.toMatch(
        /Other programme quote|other-programme|private-s3|Other workspace fact|Unconfirmed claim/,
      );
      expect(output).not.toContain(source.revisionId);
    };
    const draft = await download(id).expect(200);
    verifyFactAndSource(draft.text);
    expect(draft.text).not.toContain('Needs re-check');
    await publish(id).expect(201);
    await db
      .update(facts)
      .set({
        statement: 'New private wording',
        sourceLocator: null,
        revision: 2,
      })
      .where(and(eq(facts.id, confirmed.id), eq(facts.brandId, id)));
    await db
      .update(sourceFiles)
      .set({ currentRevision: 2 })
      .where(and(eq(sourceFiles.id, source.fileId), eq(sourceFiles.brandId, id)));
    const exported = await download(id).expect(200);
    verifyFactAndSource(exported.text);
    expect(exported.text).toContain('**Needs re-check.**');
    expect(exported.text).not.toMatch(/New private wording|new-programme/);
  });

  it('never shows or changes another brand reviews or versions', async () => {
    const a = await createBrand();
    const b = await createBrand();
    await prepare(a.id);
    const original = await publish(a.id).expect(201);
    const other = await request(app.getHttpServer())
      .get(`${path(b.id)}/package`)
      .expect(200);
    expect(packageSchema.parse(other.body)).toMatchObject({
      latest_version: null,
      sections: strategySections
        .filter((s) => s.id !== 'basics')
        .map((s) => ({ section_id: s.id, status: 'not_ready', review_id: null })),
    });
    expect(
      (
        await request(app.getHttpServer())
          .get(`${path(b.id)}/versions`)
          .expect(200)
      ).body,
    ).toEqual({ versions: [] });
    await request(app.getHttpServer())
      .get(`${path(b.id)}/versions/1`)
      .expect(404);
    expect((await review(b.id).expect(409)).body).toMatchObject({
      error: { code: 'REVISION_CONFLICT' },
    });
    await publish(b.id).expect(409);
    expect(
      await db
        .select()
        .from(strategySectionReviews)
        .where(eq(strategySectionReviews.brandId, b.id)),
    ).toEqual([]);
    expect(
      (
        await request(app.getHttpServer())
          .get(`${path(a.id)}/versions/1`)
          .expect(200)
      ).body,
    ).toEqual(original.body);
  });
  it('returns 404 for an unknown or malformed version number and checks unknown brands', async () => {
    const brand = await createBrand();
    for (const n of [
      '1',
      '2',
      '0',
      '-1',
      '1.5',
      '1000001',
      'bad',
      'Infinity',
      '01',
      '1.0',
      '1e0',
    ]) {
      expect(
        (
          await request(app.getHttpServer())
            .get(`${path(brand.id)}/versions/${n}`)
            .expect(404)
        ).body,
      ).toMatchObject({ error: { code: 'NOT_FOUND', message: 'Version not found' } });
    }
    for (const id of [randomUUID(), 'bad']) {
      for (const suffix of ['package', 'versions', 'versions/1'])
        expect(
          (
            await request(app.getHttpServer())
              .get(`${path(id)}/${suffix}`)
              .expect(404)
          ).body,
        ).toMatchObject({ error: { message: 'Brand not found' } });
      expect((await publish(id).expect(404)).body).toMatchObject({
        error: { message: 'Brand not found' },
      });
    }
    for (const body of [
      {},
      { expected_version: -1 },
      { expected_version: 1.5 },
      { expected_version: '0' },
      { expected_version: 0, extra: true },
    ]) {
      expect(
        (
          await request(app.getHttpServer())
            .post(`${path(brand.id)}/versions`)
            .send(body)
            .expect(400)
        ).body,
      ).toMatchObject({ error: { code: 'BAD_REQUEST', message: 'Invalid publish request' } });
    }
  });
});
