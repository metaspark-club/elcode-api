import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { INestApplication } from '@nestjs/common';
import type { Express } from 'express';
import request from 'supertest';
import { z } from 'zod';
import { and, eq } from 'drizzle-orm';
import { createHttpApp } from '../src/bootstrap.js';
import { parseConfig } from '../src/config/config.js';
import { BrandsRepository } from '../src/db/brands.repository.js';
import { DATABASE } from '../src/db/db.js';
import type { Db } from '../src/db/db.js';
import { evidenceItems, ingestionJobs, sourcePassages } from '../src/db/schema/ingestion.js';
import { sha256 } from '../src/sources/sources.rules.js';
import type { putSourceUsageBody } from '../src/sources/sources.schemas.js';
import { strategySections } from '../src/strategy/question-catalog.js';
import { insertFact } from './fact-fixtures.js';
import type { FactFixture } from './fact-fixtures.js';
import { captureContractResponses, registeredRoutes } from './openapi-http.js';
import { syntheticPhoto } from './source-samples.js';
import { cleanSourceObjects, sourceTestStorage } from './source-storage.js';

const doc = Buffer.from('%PDF-1.7\n');
const docV2 = Buffer.from('A new copy of the programme');
const photoV2 = Buffer.concat([syntheticPhoto, Buffer.from('v2')]);
const ttf = Buffer.from('000100000000000000000000', 'hex');
const revisionSchema = z
  .object({ id: z.uuid(), revision: z.number(), mime_type: z.string().nullable() })
  .loose();
const uploadSchema = z.object({
  file: z.object({ id: z.uuid(), brand_id: z.uuid() }),
  revision: revisionSchema,
  upload_url: z.url(),
  expires_in: z.number(),
});
const fileList = z.object({ files: z.array(z.object({ id: z.uuid() })) });
const detailSchema = z
  .object({
    file: z
      .object({ id: z.uuid(), current_revision: z.number().nullable(), archived: z.boolean() })
      .loose(),
    revisions: z.array(revisionSchema),
  })
  .loose();
const usageSchema = z
  .object({
    usage: z.object({ revision: z.number(), decision: z.string() }).loose().nullable(),
  })
  .loose();
const factSchema = z
  .object({
    id: z.uuid(),
    revision: z.number(),
    needs_recheck: z.boolean(),
    eligible_now: z.boolean(),
  })
  .loose();
const packageSchema = z
  .object({
    can_publish: z.boolean(),
    draft_changed: z.boolean(),
    blockers: z.array(z.object({ code: z.string() }).loose()),
  })
  .loose();
const versionSchema = z
  .object({
    assets: z.array(
      z.object({
        file_id: z.uuid(),
        revision: z.number(),
        kind: z.string(),
        name: z.string(),
        mime_type: z.string(),
        sha256: z.string(),
      }),
    ),
  })
  .loose();
const files = (brandId: string) => `/brands/${brandId}/files`;
const filePath = (brandId: string, fileId: string) => `${files(brandId)}/${fileId}`;
const revPath = (brandId: string, fileId: string, revision: number) =>
  `${filePath(brandId, fileId)}/revisions/${String(revision)}`;
const strategy = (brandId: string) => `/brands/${brandId}/strategy`;
const uploadBody = (filename: string, bytes: Buffer) => ({
  original_filename: filename,
  size_bytes: bytes.length,
  sha256: sha256(bytes),
});
const useInPosts = {
  expected_revision: null,
  decision: 'use_in_posts',
  rights_confirmed: true,
} as const;
const logoValue = (asset_id: string) => ({
  's6.logos': [{ id: 'logo', variant: 'primary', asset_id }],
});
const fontValue = (asset_id: string) => ({
  's6.fonts': [{ id: 'font', family: 'Brand Sans', role: 'body', asset_id }],
});

const routesUnderTest = [
  'get /brands/{brandId}/processing',
  'get /brands/{brandId}/files/{fileId}/revisions/{revision}/passages',
  'get /brands/{brandId}/files/{fileId}/revisions/{revision}/evidence',
  'get /brands/{brandId}/files/{fileId}/revisions/{revision}/photo-description',
  'post /brands/{brandId}/files/{fileId}/revisions/{revision}/replacement-text',
  'post /brands/{brandId}/files/{fileId}/revisions/{revision}/retry',
  'get /brands/{brandId}/files',
  'get /brands/{brandId}/review-queue/files',
  'get /brands/{brandId}/files/{fileId}',
  'post /brands/{brandId}/files',
  'post /brands/{brandId}/files/{fileId}/revisions',
  'post /brands/{brandId}/files/{fileId}/revisions/{revision}/complete',
  'get /brands/{brandId}/files/{fileId}/revisions/{revision}/download',
  'get /brands/{brandId}/files/{fileId}/revisions/{revision}/usage',
  'put /brands/{brandId}/files/{fileId}/revisions/{revision}/usage',
  'post /brands/{brandId}/notes',
  'post /brands/{brandId}/files/{fileId}/archive',
  'post /brands/{brandId}/files/{fileId}/restore',
] as const;

function checkLink(
  url: string,
  expiresIn: number,
  brandId: string,
  fileId: string,
  revision: number,
) {
  const signed = new URL(url);
  const suffix = `/brands/${brandId}/files/${fileId}/${String(revision)}/`;
  const position = signed.pathname.indexOf(suffix);
  expect(position >= 0).toBe(true);
  expect(z.uuidv4().safeParse(signed.pathname.slice(position + suffix.length)).success).toBe(true);
  expect(expiresIn).toBeGreaterThan(0);
  expect(expiresIn).toBeLessThanOrEqual(900);
  expect(Number(signed.searchParams.get('X-Amz-Expires'))).toBe(expiresIn);
  return signed.pathname.slice(position + 1);
}

async function put(url: string, bytes: Buffer) {
  const response = await fetch(url, {
    method: 'PUT',
    body: new Uint8Array(bytes),
    headers: { 'content-type': 'application/octet-stream' },
    signal: AbortSignal.timeout(10_000),
  });
  expect(response.status).toBe(200);
  await response.body?.cancel();
}

// Like the other integration suites, this assumes no worker runs against the same database:
// processing states stay where completion leaves them (CI's integration job starts none).
describe('A3 files and identity end to end against real Postgres and S3', () => {
  const config = parseConfig(process.env);
  const s3 = sourceTestStorage(config);
  const brandIds: string[] = [];
  let app: INestApplication<Server>;
  let db: Db;
  let validateResponses: () => void;
  const api = () => request(app.getHttpServer());

  beforeAll(async () => {
    app = await createHttpApp(config, { write: () => undefined });
    validateResponses = captureContractResponses(app.getHttpAdapter().getInstance() as Express);
    await app.init();
    db = app.get<Db>(DATABASE);
  });
  afterAll(async () => {
    try {
      validateResponses();
    } finally {
      try {
        await Promise.all(brandIds.map((id) => cleanSourceObjects(s3, config.S3_BUCKET, id)));
      } finally {
        s3.destroy();
        await app.close();
      }
    }
  });

  async function createBrand() {
    const id = randomUUID();
    await app.get(BrandsRepository).insert(id, { slug: `files-a3-${id}`, name: 'A3 brand' });
    brandIds.push(id);
    return id;
  }
  async function upload(
    brandId: string,
    input: {
      kind: 'document' | 'photo' | 'font';
      name: string;
      filename: string;
      bytes: Buffer;
    },
  ) {
    const created = uploadSchema.parse(
      (
        await api()
          .post(files(brandId))
          .send({
            kind: input.kind,
            name: input.name,
            ...uploadBody(input.filename, input.bytes),
          })
          .expect(201)
      ).body,
    );
    const fileId = created.file.id;
    expect(created.revision.revision).toBe(1);
    checkLink(created.upload_url, created.expires_in, brandId, fileId, 1);
    await put(created.upload_url, input.bytes);
    const completed = revisionSchema.parse(
      (
        await api()
          .post(`${revPath(brandId, fileId, 1)}/complete`)
          .expect(200)
      ).body,
    );
    return {
      fileId,
      revision: 1 as const,
      revisionId: completed.id,
      path: filePath(brandId, fileId),
    };
  }
  async function replace(
    brandId: string,
    fileId: string,
    expectedRevision: number,
    input: { filename: string; bytes: Buffer },
    complete = true,
  ) {
    const created = uploadSchema.parse(
      (
        await api()
          .post(`${filePath(brandId, fileId)}/revisions`)
          .send({
            expected_revision: expectedRevision,
            ...uploadBody(input.filename, input.bytes),
          })
          .expect(201)
      ).body,
    );
    const revision = created.revision.revision;
    checkLink(created.upload_url, created.expires_in, brandId, fileId, revision);
    await put(created.upload_url, input.bytes);
    if (complete)
      await api()
        .post(`${revPath(brandId, fileId, revision)}/complete`)
        .expect(200);
    return { revision, revisionId: created.revision.id };
  }
  async function usage(brandId: string, fileId: string, revision: number) {
    return usageSchema.parse(
      (
        await api()
          .get(`${revPath(brandId, fileId, revision)}/usage`)
          .expect(200)
      ).body,
    );
  }
  function decide(
    brandId: string,
    fileId: string,
    revision: number,
    body: z.infer<typeof putSourceUsageBody>,
    status = 200,
  ) {
    return api()
      .put(`${revPath(brandId, fileId, revision)}/usage`)
      .send(body)
      .expect(status);
  }
  async function queue(brandId: string) {
    return fileList
      .parse((await api().get(`/brands/${brandId}/review-queue/files`).expect(200)).body)
      .files.map(({ id }) => id);
  }
  async function library(brandId: string, archived = false) {
    return fileList
      .parse((await api().get(files(brandId)).query({ archived }).expect(200)).body)
      .files.map(({ id }) => id);
  }
  async function fact(brandId: string, factId: string) {
    return factSchema.parse(
      (await api().get(`/brands/${brandId}/facts/${factId}`).expect(200)).body,
    );
  }
  async function eligibleIds(brandId: string) {
    return z
      .object({ facts: z.array(z.object({ id: z.uuid() })) })
      .parse((await api().get(`/brands/${brandId}/facts?eligible=true`).expect(200)).body)
      .facts.map(({ id }) => id)
      .sort();
  }
  let ordinal = 0;
  /**
   * A confirmed public fact taken from a stored document revision, as evidence confirmation
   * would leave it: a passage and an evidence item on the revision's ingestion job, and a fact
   * linked to both. With `sourceLocator: null` it is a hand-typed fact instead.
   */
  async function sourceFact(
    brandId: string,
    source: { fileId: string; revision: number; revisionId: string },
    statement: string,
    overrides: Partial<FactFixture> = {},
  ) {
    const fixture = {
      brandId,
      statement,
      type: 'offer',
      status: 'confirmed',
      publicUse: 'yes',
      ...overrides,
    } satisfies FactFixture;
    if (overrides.sourceLocator === null) return insertFact(db, fixture);
    const [job] = await db
      .select({ operationId: ingestionJobs.operationId })
      .from(ingestionJobs)
      .where(
        and(
          eq(ingestionJobs.brandId, brandId),
          eq(ingestionJobs.fileId, source.fileId),
          eq(ingestionJobs.revision, source.revision),
        ),
      );
    if (!job) throw new Error('Expected an ingestion job for the source revision');
    ordinal += 1;
    const at = { brandId, fileId: source.fileId, revision: source.revision };
    await db.insert(sourcePassages).values({
      ...at,
      ordinal,
      text: statement,
      language: 'en',
      locator: { page: null, page_end: null, heading_path: [], paragraph: 1, table: null },
      instructionLike: false,
    });
    const [evidence] = await db
      .insert(evidenceItems)
      .values({
        ...at,
        operationId: job.operationId,
        passageOrdinal: ordinal,
        // As a confirmation leaves it: reviewed once, so a superseded job keeps its passage.
        status: 'confirmed',
        reviewRevision: 2,
        reviewedBy: 'pilot_user',
        reviewedAt: new Date(),
        statement,
        quote: statement,
        type: 'offer',
        supportLevel: 'stated',
        entities: [],
        fieldHints: [],
        sensitivity: 'public',
        confidence: 1,
      })
      .returning({ id: evidenceItems.id });
    if (!evidence) throw new Error('Expected an evidence item');
    return insertFact(db, {
      ...fixture,
      evidenceId: evidence.id,
      sourceLocator: { source_revision_id: source.revisionId },
    });
  }
  async function detail(brandId: string, fileId: string) {
    return detailSchema.parse((await api().get(filePath(brandId, fileId)).expect(200)).body);
  }
  async function packageStatus(brandId: string) {
    return packageSchema.parse(
      (
        await api()
          .get(`${strategy(brandId)}/package`)
          .expect(200)
      ).body,
    );
  }
  const archive = (brandId: string, fileId: string, action: 'archive' | 'restore') =>
    api()
      .post(`${filePath(brandId, fileId)}/${action}`)
      .expect(200);
  async function assertDownload(brandId: string, fileId: string, revision: number, bytes: Buffer) {
    const link = z.object({ download_url: z.url(), expires_in: z.number() }).parse(
      (
        await api()
          .get(`${revPath(brandId, fileId, revision)}/download`)
          .expect(200)
          .expect('Cache-Control', 'no-store')
      ).body,
    );
    checkLink(link.download_url, link.expires_in, brandId, fileId, revision);
    const fetched = await fetch(link.download_url, { signal: AbortSignal.timeout(5000) });
    expect(fetched.status).toBe(200);
    expect(fetched.headers.get('content-disposition')).toBe('attachment');
    expect(Buffer.from(await fetched.arrayBuffer())).toEqual(bytes);
  }

  it('refuses use in posts without confirmed rights and known consent, for every kind', async () => {
    const b = await createBrand();
    const document = await upload(b, {
      kind: 'document',
      name: 'Programme',
      filename: 'programme.pdf',
      bytes: doc,
    });
    const photo = await upload(b, {
      kind: 'photo',
      name: 'Team',
      filename: 'team.png',
      bytes: syntheticPhoto,
    });
    const font = await upload(b, {
      kind: 'font',
      name: 'Brand font',
      filename: 'brand.ttf',
      bytes: ttf,
    });
    const note = detailSchema.parse(
      (
        await api()
          .post(`/brands/${b}/notes`)
          .send({ name: 'Programme note', text: 'We offer group sessions.' })
          .expect(201)
      ).body,
    );
    const ids = [document.fileId, photo.fileId, font.fileId, note.file.id];
    expect((await queue(b)).sort()).toEqual(ids.toSorted());
    const refused = (
      fileId: string,
      body: z.infer<typeof putSourceUsageBody>,
      reason: 'rights' | 'consent',
    ) =>
      decide(b, fileId, 1, body, 400).expect(({ body: error }) => {
        expect(error).toMatchObject({
          error: {
            code: 'BAD_REQUEST',
            message:
              reason === 'rights'
                ? 'Confirm usage rights before using this file in posts.'
                : 'Confirm consent or indicate that no people are present before using this file in posts.',
          },
        });
      });
    // The photo's consent is known here, so only the rights rule can refuse it.
    const consented = { people_present: true, people_consent: 'yes' } as const;
    for (const id of ids)
      await refused(
        id,
        {
          ...useInPosts,
          rights_confirmed: false,
          ...(id === photo.fileId ? consented : {}),
        },
        'rights',
      );
    for (const people_consent of ['unknown', 'no', null] as const)
      await refused(
        photo.fileId,
        { ...useInPosts, people_present: true, people_consent },
        'consent',
      );
    await refused(
      photo.fileId,
      { ...useInPosts, people_present: null, people_consent: null },
      'consent',
    );
    await refused(document.fileId, { ...useInPosts, people_consent: 'unknown' }, 'consent');
    for (const id of ids) expect(await usage(b, id, 1)).toMatchObject({ usage: null });
    expect((await queue(b)).sort()).toEqual(ids.toSorted());

    const sourced = await sourceFact(b, document, 'Group sessions are available.');
    const hand = await sourceFact(b, document, 'Personal sessions are available.', {
      sourceLocator: null,
    });
    expect(await eligibleIds(b)).toEqual([hand.id]);
    expect((await fact(b, sourced.id)).eligible_now).toBe(false);
    expect((await fact(b, hand.id)).eligible_now).toBe(true);
    for (const [expected_revision, decision] of [
      [null, 'reference_only'],
      [1, 'do_not_use'],
      [2, 'use_in_posts'],
    ] as const) {
      await decide(b, document.fileId, 1, {
        expected_revision,
        decision,
        rights_confirmed: decision === 'use_in_posts',
      });
      const eligible = decision === 'use_in_posts';
      expect((await fact(b, sourced.id)).eligible_now).toBe(eligible);
      expect((await fact(b, hand.id)).eligible_now).toBe(true);
      expect(await eligibleIds(b)).toEqual((eligible ? [sourced.id, hand.id] : [hand.id]).sort());
    }
    await decide(b, photo.fileId, 1, {
      ...useInPosts,
      people_present: true,
      people_consent: 'yes',
    });
    await decide(b, font.fileId, 1, useInPosts);
    await decide(b, note.file.id, 1, {
      expected_revision: null,
      decision: 'reference_only',
      rights_confirmed: false,
    });
    expect(await queue(b)).toEqual([]);
  });

  it('a replaced file needs a new decision and flags facts from the old version', async () => {
    const b = await createBrand();
    const d = await upload(b, {
      kind: 'document',
      name: 'Programme',
      filename: 'programme.pdf',
      bytes: doc,
    });
    const o = await upload(b, {
      kind: 'document',
      name: 'Other programme',
      filename: 'other.pdf',
      bytes: doc,
    });
    for (const id of [d.fileId, o.fileId]) await decide(b, id, 1, useInPosts);
    const oldUsage = await usage(b, d.fileId, 1);
    const a = await sourceFact(b, d, 'Group sessions are available.');
    const unconfirmed = await sourceFact(b, d, 'Evening sessions are available.', {
      status: 'unconfirmed',
    });
    const c = await sourceFact(b, d, 'Weekend sessions are available.', {
      status: 'retired',
    });
    const x = await sourceFact(b, o, 'Personal sessions are available.');
    const h = await sourceFact(b, d, 'Online sessions are available.', {
      sourceLocator: null,
    });
    const before = await Promise.all([a, unconfirmed, c, x, h].map(({ id }) => fact(b, id)));
    expect(await eligibleIds(b)).toEqual([a.id, x.id, h.id].sort());
    const next = await replace(
      b,
      d.fileId,
      1,
      { filename: 'programme-v2.txt', bytes: docV2 },
      false,
    );
    expect(next.revision).toBe(2);
    for (const [index, row] of [a, unconfirmed, c].entries()) {
      expect(await fact(b, row.id)).toEqual(before[index]);
      expect(await fact(b, row.id)).toMatchObject({ revision: row.revision, needs_recheck: false });
    }
    expect((await detail(b, d.fileId)).file.current_revision).toBe(1);
    expect(await eligibleIds(b)).toContain(a.id);
    expect(await queue(b)).not.toContain(d.fileId);

    const completePath = `${revPath(b, d.fileId, 2)}/complete`;
    await api().post(completePath).expect(200);
    expect(await usage(b, d.fileId, 2)).toMatchObject({ usage: null });
    expect(await usage(b, d.fileId, 1)).toEqual(oldUsage);
    expect((await detail(b, d.fileId)).file.current_revision).toBe(2);
    expect(await queue(b)).toContain(d.fileId);
    for (const row of [a, unconfirmed])
      expect(await fact(b, row.id)).toMatchObject({
        revision: row.revision + 1,
        needs_recheck: true,
        eligible_now: false,
      });
    for (const [index, row] of [c, x, h].entries())
      expect(await fact(b, row.id)).toEqual(before[index + 2]);
    expect(await eligibleIds(b)).toEqual([x.id, h.id].sort());
    await api().post(completePath).expect(200);
    for (const row of [a, unconfirmed])
      expect((await fact(b, row.id)).revision).toBe(row.revision + 1);
    await api()
      .post(`/brands/${b}/facts/${a.id}/confirm`)
      .send({ expected_revision: a.revision + 1 })
      .expect(200);
    expect(await fact(b, a.id)).toMatchObject({ needs_recheck: false, eligible_now: false });
    expect(await eligibleIds(b)).toEqual([x.id, h.id].sort());
    await decide(b, d.fileId, 2, useInPosts);
    expect(await queue(b)).not.toContain(d.fileId);
    expect((await fact(b, a.id)).eligible_now).toBe(false);
    expect(await eligibleIds(b)).toEqual([x.id, h.id].sort());
    expect(await usage(b, d.fileId, 1)).toEqual(oldUsage);
  });

  it('archiving hides a file from new work and restore brings it back', async () => {
    const b = await createBrand();
    const d = await upload(b, {
      kind: 'document',
      name: 'Programme',
      filename: 'programme.pdf',
      bytes: doc,
    });
    const u = await upload(b, {
      kind: 'document',
      name: 'Undecided',
      filename: 'undecided.pdf',
      bytes: doc,
    });
    await decide(b, d.fileId, 1, useInPosts);
    const f = await sourceFact(b, d, 'Group sessions are available.');
    const oldUsage = await usage(b, d.fileId, 1);
    const revisions = (await detail(b, d.fileId)).revisions;
    expect(await eligibleIds(b)).toEqual([f.id]);
    expect((await fact(b, f.id)).eligible_now).toBe(true);
    for (const id of [d.fileId, u.fileId]) {
      const first: unknown = (await archive(b, id, 'archive')).body;
      expect((await archive(b, id, 'archive')).body).toEqual(first);
    }
    expect(await library(b)).toEqual([]);
    expect((await library(b, true)).sort()).toEqual([d.fileId, u.fileId].sort());
    expect(await queue(b)).toEqual([]);
    expect(await eligibleIds(b)).toEqual([]);
    expect((await fact(b, f.id)).eligible_now).toBe(false);
    expect(await detail(b, d.fileId)).toMatchObject({ file: { archived: true }, revisions });
    expect(await usage(b, d.fileId, 1)).toEqual(oldUsage);
    await assertDownload(b, d.fileId, 1, doc);
    const archivedRequests = [
      api()
        .post(`${d.path}/revisions`)
        .send({ expected_revision: 1, ...uploadBody('programme-v2.txt', docV2) }),
      api()
        .post(`${revPath(b, d.fileId, 1)}/replacement-text`)
        .send({ text: 'Group sessions are available.' }),
      api().post(`${revPath(b, d.fileId, 1)}/retry`),
    ];
    for (const call of archivedRequests)
      await call.expect(409).expect(({ body }) => {
        expect(body).toMatchObject({ error: { code: 'FILE_ARCHIVED' } });
      });
    for (const id of [d.fileId, u.fileId]) await archive(b, id, 'restore');
    expect((await library(b)).sort()).toEqual([d.fileId, u.fileId].sort());
    expect(await library(b, true)).toEqual([]);
    expect(await queue(b)).toEqual([u.fileId]);
    expect(await eligibleIds(b)).toEqual([f.id]);
    expect((await fact(b, f.id)).eligible_now).toBe(true);
    await api()
      .post(`${d.path}/revisions`)
      .send({ expected_revision: 1, ...uploadBody('programme-v2.txt', docV2) })
      .expect(201);
  });

  it('identity assets from real uploads link whatever their decision, freeze per version and block publishing while archived', async () => {
    const b = await createBrand();
    const l = await upload(b, {
      kind: 'photo',
      name: 'Logo',
      filename: 'logo.png',
      bytes: syntheticPhoto,
    });
    const t = await upload(b, {
      kind: 'font',
      name: 'Brand font',
      filename: 'brand.ttf',
      bytes: ttf,
    });
    await decide(b, l.fileId, 1, {
      expected_revision: null,
      decision: 'do_not_use',
      rights_confirmed: false,
    });
    expect(await usage(b, t.fileId, 1)).toMatchObject({ usage: null });
    for (const section of strategySections) {
      for (const question of section.questions) {
        const linked = ['6.2', '6.4'].includes(question.id);
        const value =
          question.id === '6.2'
            ? logoValue(l.fileId)
            : question.id === '6.4'
              ? fontValue(t.fileId)
              : {};
        await api()
          .put(`${strategy(b)}/answers/${question.id}`)
          .send({ value, expected_revision: 0, decide_later: !linked })
          .expect(200)
          .expect(({ body }) => {
            expect(body).toMatchObject({
              state: linked ? 'answered' : 'decide_later',
              revision: 1,
            });
          });
      }
      if (section.id !== 'basics')
        await api()
          .post(`${strategy(b)}/sections/${section.id}/review`)
          .send({ answer_revisions: Object.fromEntries(section.questions.map((q) => [q.id, 1])) })
          .expect(200);
    }
    expect(await packageStatus(b)).toMatchObject({ can_publish: true });
    const v1 = versionSchema.parse(
      (
        await api()
          .post(`${strategy(b)}/versions`)
          .send({ expected_version: 0 })
          .expect(201)
      ).body,
    );
    const frozen = [
      {
        file_id: l.fileId,
        revision: 1,
        kind: 'photo',
        name: 'Logo',
        mime_type: 'image/png',
        sha256: sha256(syntheticPhoto),
      },
      {
        file_id: t.fileId,
        revision: 1,
        kind: 'font',
        name: 'Brand font',
        mime_type: 'font/ttf',
        sha256: sha256(ttf),
      },
    ].sort((a, b) => a.file_id.localeCompare(b.file_id));
    expect(v1.assets).toEqual(frozen);
    const next = await replace(b, l.fileId, 1, { filename: 'logo-v2.png', bytes: photoV2 });
    expect(next.revision).toBe(2);
    expect((await detail(b, l.fileId)).revisions.find((r) => r.revision === 2)).toMatchObject({
      mime_type: 'image/png',
    });
    expect(await packageStatus(b)).toMatchObject({ draft_changed: true });
    expect(
      (
        await api()
          .get(`${strategy(b)}/versions/1`)
          .expect(200)
      ).body,
    ).toEqual(v1);
    await archive(b, t.fileId, 'archive');
    expect(await packageStatus(b)).toMatchObject({
      can_publish: false,
      blockers: [{ code: 'ASSET_ARCHIVED', question_id: '6.4', file_id: t.fileId }],
    });
    await api()
      .post(`${strategy(b)}/versions`)
      .send({ expected_version: 1 })
      .expect(409)
      .expect(({ body }) => {
        expect(body).toMatchObject({ error: { code: 'PUBLISH_BLOCKED' } });
      });
    await api()
      .put(`${strategy(b)}/answers/6.4`)
      .send({ value: fontValue(t.fileId), expected_revision: 1, decide_later: false })
      .expect(400)
      .expect(({ body }) => {
        expect(body).toMatchObject({ error: { message: 'File is archived' } });
      });
    await archive(b, t.fileId, 'restore');
    expect(await packageStatus(b)).toMatchObject({ can_publish: true, blockers: [] });
    const v2 = versionSchema.parse(
      (
        await api()
          .post(`${strategy(b)}/versions`)
          .send({ expected_version: 1 })
          .expect(201)
      ).body,
    );
    expect(v2.assets).toEqual(
      frozen.map((asset) =>
        asset.file_id === l.fileId ? { ...asset, revision: 2, sha256: sha256(photoV2) } : asset,
      ),
    );
    expect(
      (
        await api()
          .get(`${strategy(b)}/versions/1`)
          .expect(200)
      ).body,
    ).toEqual(v1);
    const history = z.object({ versions: z.array(z.object({ number: z.number() })) }).parse(
      (
        await api()
          .get(`${strategy(b)}/versions`)
          .expect(200)
      ).body,
    );
    expect(history.versions.map((v) => v.number)).toEqual([2, 1]);
  });

  it('no files, usage, processing or identity route reads or changes another brand', async () => {
    const a = await createBrand();
    const b = await createBrand();
    const d = await upload(a, {
      kind: 'document',
      name: 'Programme',
      filename: 'programme.pdf',
      bytes: doc,
    });
    await decide(a, d.fileId, 1, useInPosts);
    const p = await upload(a, {
      kind: 'photo',
      name: 'Team',
      filename: 'team.png',
      bytes: syntheticPhoto,
    });
    const note = detailSchema.parse(
      (
        await api()
          .post(`/brands/${a}/notes`)
          .send({ name: 'Programme note', text: 'We offer group sessions.' })
          .expect(201)
      ).body,
    );
    const l = await upload(a, {
      kind: 'photo',
      name: 'Logo',
      filename: 'logo.png',
      bytes: syntheticPhoto,
    });
    const t = await upload(a, {
      kind: 'font',
      name: 'Brand font',
      filename: 'brand.ttf',
      bytes: ttf,
    });
    await api()
      .put(`${strategy(a)}/answers/6.2`)
      .send({ value: logoValue(l.fileId), expected_revision: 0, decide_later: false })
      .expect(200);
    expect(
      registeredRoutes(app.getHttpAdapter().getInstance())
        .filter((route) =>
          ['/files', '/review-queue', '/notes', '/processing'].some((prefix) =>
            route.split(' ')[1]?.startsWith(`/brands/{brandId}${prefix}`),
          ),
        )
        .sort(),
    ).toEqual([...routesUnderTest].sort());

    const allFiles = [d.fileId, p.fileId, note.file.id, l.fileId, t.fileId];
    async function snapshot() {
      return {
        library: await library(a),
        archived: await library(a, true),
        queue: await queue(a),
        processing: (await api().get(`/brands/${a}/processing`).expect(200)).body as unknown,
        details: await Promise.all(allFiles.map((id) => detail(a, id))),
        usages: await Promise.all(allFiles.map((id) => usage(a, id, 1))),
        package: await packageStatus(a),
        answers: (
          await api()
            .get(`${strategy(a)}/answers`)
            .expect(200)
        ).body as unknown,
      };
    }
    const before = await snapshot();
    const foreign = filePath(b, d.fileId);
    const revision = revPath(b, d.fileId, 1);
    const table: {
      route: (typeof routesUnderTest)[number];
      call: () => request.Test;
      expect: number;
    }[] = [
      { route: 'get /brands/{brandId}/files', call: () => api().get(files(b)), expect: 200 },
      {
        route: 'get /brands/{brandId}/files',
        call: () => api().get(`${files(b)}?archived=true`),
        expect: 200,
      },
      {
        route: 'get /brands/{brandId}/review-queue/files',
        call: () => api().get(`/brands/${b}/review-queue/files`),
        expect: 200,
      },
      {
        route: 'get /brands/{brandId}/processing',
        call: () => api().get(`/brands/${b}/processing`),
        expect: 200,
      },
      {
        route: 'post /brands/{brandId}/files',
        call: () =>
          api()
            .post(files(b))
            .send({ name: 'B programme', kind: 'document', ...uploadBody('b.pdf', doc) }),
        expect: 201,
      },
      {
        route: 'post /brands/{brandId}/notes',
        call: () =>
          api()
            .post(`/brands/${b}/notes`)
            .send({ name: 'B note', text: 'B offers personal sessions.' }),
        expect: 201,
      },
      {
        route: 'get /brands/{brandId}/files/{fileId}',
        call: () => api().get(foreign),
        expect: 404,
      },
      {
        route: 'post /brands/{brandId}/files/{fileId}/revisions',
        call: () =>
          api()
            .post(`${foreign}/revisions`)
            .send({ expected_revision: 1, ...uploadBody('programme-v2.txt', docV2) }),
        expect: 404,
      },
      {
        route: 'post /brands/{brandId}/files/{fileId}/revisions/{revision}/complete',
        call: () => api().post(`${revision}/complete`),
        expect: 404,
      },
      {
        route: 'get /brands/{brandId}/files/{fileId}/revisions/{revision}/download',
        call: () => api().get(`${revision}/download`),
        expect: 404,
      },
      {
        route: 'get /brands/{brandId}/files/{fileId}/revisions/{revision}/usage',
        call: () => api().get(`${revision}/usage`),
        expect: 404,
      },
      {
        route: 'put /brands/{brandId}/files/{fileId}/revisions/{revision}/usage',
        call: () =>
          api()
            .put(`${revision}/usage`)
            .send({ ...useInPosts, expected_revision: 1 }),
        expect: 404,
      },
      {
        route: 'post /brands/{brandId}/files/{fileId}/archive',
        call: () => api().post(`${foreign}/archive`),
        expect: 404,
      },
      {
        route: 'post /brands/{brandId}/files/{fileId}/restore',
        call: () => api().post(`${foreign}/restore`),
        expect: 404,
      },
      {
        route: 'get /brands/{brandId}/files/{fileId}/revisions/{revision}/passages',
        call: () => api().get(`${revision}/passages`),
        expect: 404,
      },
      {
        route: 'get /brands/{brandId}/files/{fileId}/revisions/{revision}/evidence',
        call: () => api().get(`${revision}/evidence`),
        expect: 404,
      },
      {
        route: 'get /brands/{brandId}/files/{fileId}/revisions/{revision}/photo-description',
        call: () => api().get(`${revPath(b, p.fileId, 1)}/photo-description`),
        expect: 404,
      },
      {
        route: 'post /brands/{brandId}/files/{fileId}/revisions/{revision}/replacement-text',
        call: () =>
          api()
            .post(`${revision}/replacement-text`)
            .send({ text: 'Group sessions are available.' }),
        expect: 404,
      },
      {
        route: 'post /brands/{brandId}/files/{fileId}/revisions/{revision}/retry',
        call: () => api().post(`${revision}/retry`),
        expect: 404,
      },
    ];
    const called = new Set<string>();
    for (const row of table) {
      const response = await row.call().expect(row.expect);
      called.add(row.route);
      if (row.expect === 200) expect(response.body).toEqual({ files: [] });
      if (row.expect === 201) expect(response.body).toMatchObject({ file: { brand_id: b } });
    }
    expect([...called].sort()).toEqual([...routesUnderTest].sort());
    for (const [question, value] of [
      ['6.2', logoValue(l.fileId)],
      ['6.4', fontValue(t.fileId)],
    ] as const) {
      await api()
        .put(`${strategy(b)}/answers/${question}`)
        .send({ value, expected_revision: 0, decide_later: false })
        .expect(400)
        .expect(({ body }) => {
          expect(body).toMatchObject({ error: { message: 'Unknown file' } });
        });
    }
    expect(await snapshot()).toEqual(before);

    const bBlockers = (await packageStatus(b)).blockers;
    await archive(a, l.fileId, 'archive');
    expect((await packageStatus(a)).blockers).toContainEqual({
      code: 'ASSET_ARCHIVED',
      question_id: '6.2',
      file_id: l.fileId,
    });
    const bPackage = await packageStatus(b);
    expect(bPackage.blockers.some((blocker) => blocker.code === 'ASSET_ARCHIVED')).toBe(false);
    expect(JSON.stringify(bPackage)).not.toContain(l.fileId);
    expect(bPackage.blockers).toEqual(bBlockers);
    await archive(a, l.fileId, 'restore');
    expect(
      (await packageStatus(a)).blockers.some((blocker) => blocker.code === 'ASSET_ARCHIVED'),
    ).toBe(false);
  });
});
