import { HeadObjectCommand } from '@aws-sdk/client-s3';
import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { INestApplication } from '@nestjs/common';
import type { Express } from 'express';
import request from 'supertest';
import { z } from 'zod';
import { createHttpApp } from '../src/bootstrap.js';
import { parseConfig } from '../src/config/config.js';
import { BrandsRepository } from '../src/db/brands.repository.js';
import { DATABASE } from '../src/db/db.js';
import type { Db } from '../src/db/db.js';
import { ingestionJobs } from '../src/db/schema/ingestion.js';
import { sourceUsageDecisionLog, sourceUsageDecisions } from '../src/db/schema/source-usage.js';
import { sourceRevisions } from '../src/db/schema/sources.js';
import { AbandonedUploadCleanup } from '../src/sources/abandoned-upload-cleanup.js';
import { SourceStorageProvider } from '../src/sources/source-storage.provider.js';
import { SourcesRepository } from '../src/sources/sources.repository.js';
import { MAX_FILE_BYTES, sha256 } from '../src/sources/sources.rules.js';
import { and, asc, eq, sql } from 'drizzle-orm';
import { captureContractResponses } from './openapi-http.js';
import { cleanSourceObjects, sourceTestStorage } from './source-storage.js';

const pdf = Buffer.from('%PDF-1.7\n');
const replacement = Buffer.from('A new copy of the price list');
const png = Buffer.from('89504e470d0a1a0a0102', 'hex');
const upload = z.object({
  file: z.object({ id: z.uuid(), current_revision: z.number().nullable() }),
  revision: z.object({
    revision: z.number(),
    original_filename: z.string(),
    processing_state: z.enum(['pending', 'stored']),
  }),
  upload_url: z.url(),
  expires_in: z.number(),
});
const download = z.object({ download_url: z.url(), expires_in: z.number() });
const fileList = z.object({ files: z.array(z.object({ id: z.uuid() })) });
const revisionDetail = z.object({
  revision: z.number(),
  processing_state: z.string(),
  mime_type: z.string().nullable(),
});
const fileDetail = z.object({
  file: z.object({ id: z.uuid(), current_revision: z.number().nullable(), archived: z.boolean() }),
  revisions: z.array(revisionDetail),
});

const files = (brandId: string) => `/brands/${brandId}/files`;
const uploadBody = (bytes: Buffer) => ({
  original_filename: 'price-list.pdf',
  size_bytes: bytes.length,
  sha256: sha256(bytes),
});
const revPath = (filePath: string, revision: number) => `${filePath}/revisions/${String(revision)}`;
const queuePath = (brandId: string) => `/brands/${brandId}/review-queue/files`;
const referenceOnly = {
  expected_revision: null,
  decision: 'reference_only',
  rights_confirmed: false,
} as const;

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

describe('source files against real Postgres and S3', () => {
  const config = parseConfig(process.env);
  const s3 = sourceTestStorage(config);
  const brandIds: string[] = [];
  let app: INestApplication<Server>;
  let validateResponses: () => void;

  beforeAll(async () => {
    app = await createHttpApp(config, { write: () => undefined });
    validateResponses = captureContractResponses(app.getHttpAdapter().getInstance() as Express);
    await app.init();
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

  const api = () => request(app.getHttpServer());

  async function createBrand() {
    const id = randomUUID();
    await app
      .get(BrandsRepository)
      .insert(id, { slug: `sources-${id}`, name: 'Sources test brand' });
    brandIds.push(id);
    return id;
  }

  async function create(brandId: string, bytes = pdf, kind = 'document') {
    const { size_bytes, sha256: checksum } = uploadBody(bytes);
    const response = await api()
      .post(files(brandId))
      .send({ name: 'Price list', kind, size_bytes, sha256: checksum })
      .expect(201)
      .expect('Cache-Control', 'no-store');
    return upload.parse(response.body);
  }

  async function queue(brandId: string) {
    return fileList.parse((await api().get(queuePath(brandId)).expect(200)).body).files;
  }

  it('stores fonts without analysis and rejects an image uploaded as a font', async () => {
    const brandId = await createBrand();
    const bytes = Buffer.from('000100000000000000000000', 'hex');
    const initial = await create(brandId, bytes, 'font');
    const fileId = initial.file.id;
    const revisionPath = revPath(`${files(brandId)}/${fileId}`, 1);
    await put(initial.upload_url, bytes);
    await api()
      .post(`${revisionPath}/complete`)
      .expect(200)
      .expect(({ body }) => {
        expect(body).toMatchObject({ processing_state: 'stored', mime_type: 'font/ttf' });
      });
    // Replaying completion must also leave the font without an ingestion job.
    await api().post(`${revisionPath}/complete`).expect(200);
    const db = app.get<Db>(DATABASE);
    expect(await db.select().from(ingestionJobs).where(eq(ingestionJobs.brandId, brandId))).toEqual(
      [],
    );
    await api().get(`/brands/${brandId}/processing`).expect(200, { files: [] });
    await api()
      .post(`${revisionPath}/replacement-text`)
      .send({ text: 'Font text' })
      .expect(409)
      .expect(({ body }) => {
        expect(body).toMatchObject({ error: { code: 'NOT_APPLICABLE_FOR_FONTS' } });
      });
    const invalid = await create(brandId, png, 'font');
    await put(invalid.upload_url, png);
    await api()
      .post(`${revPath(`${files(brandId)}/${invalid.file.id}`, 1)}/complete`)
      .expect(422)
      .expect(({ body }) => {
        expect(body).toMatchObject({ error: { code: 'UNSUPPORTED_FILE_TYPE' } });
      });
  });

  async function assertRemoved(key: string) {
    await expect(
      s3.send(
        new HeadObjectCommand({
          Bucket: config.S3_BUCKET,
          Key: key,
        }),
      ),
    ).rejects.toMatchObject({ $metadata: { httpStatusCode: 404 } });
  }

  async function assertDownload(brandId: string, fileId: string, revision: number, bytes: Buffer) {
    const response = await api()
      .get(`${revPath(`${files(brandId)}/${fileId}`, revision)}/download`)
      .expect(200)
      .expect('Cache-Control', 'no-store');
    const link = download.parse(response.body);
    const key = checkLink(link.download_url, link.expires_in, brandId, fileId, revision);
    const fetched = await fetch(link.download_url, { signal: AbortSignal.timeout(5000) });
    expect(fetched.status).toBe(200);
    expect(fetched.headers.get('content-disposition')).toBe('attachment');
    expect(Buffer.from(await fetched.arrayBuffer())).toEqual(bytes);
    return key;
  }

  it('rejects replacement text and retry before a photo description fails', async () => {
    const brandId = await createBrand();
    const photo = await create(brandId, png, 'photo');
    const revision = revPath(`${files(brandId)}/${photo.file.id}`, 1);
    await put(photo.upload_url, png);
    await api().post(`${revision}/complete`).expect(200);
    const error = { error: { code: 'NOT_APPLICABLE_FOR_PHOTOS' } };
    expect(
      (await api().post(`${revision}/replacement-text`).send({ text: 'English text.' }).expect(409))
        .body,
    ).toMatchObject(error);
    expect((await api().post(`${revision}/retry`).expect(409)).body).toMatchObject(error);
    const other = await createBrand();
    await api()
      .post(`${revPath(`${files(other)}/${photo.file.id}`, 1)}/retry`)
      .expect(404);
    const jobs = await app
      .get<Db>(DATABASE)
      .select()
      .from(ingestionJobs)
      .where(eq(ingestionJobs.brandId, brandId));
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ step: 'describe_photo', runNumber: 1 });
  });

  it('abandons expired staging only, skips locked revisions, and retries a failed deletion', async () => {
    const brandId = await createBrand();
    const first = await create(brandId);
    const orphan = await create(brandId);
    const filePath = `${files(brandId)}/${first.file.id}`;
    const orphanPath = `${files(brandId)}/${orphan.file.id}`;
    expect(fileList.parse((await api().get(files(brandId)).expect(200)).body).files).toEqual([]);
    await put(first.upload_url, pdf);
    await api()
      .post(`${revPath(filePath, 1)}/complete`)
      .expect(200);
    const beginReplacement = async () =>
      upload.parse(
        (
          await api()
            .post(`${filePath}/revisions`)
            .send({ expected_revision: 1, ...uploadBody(pdf) })
            .expect(201)
        ).body,
      );
    const stale = await beginReplacement();
    const withinGrace = await beginReplacement();
    for (const pending of [orphan, stale, withinGrace]) await put(pending.upload_url, pdf);

    const db = app.get<Db>(DATABASE);
    const revisionIs = (fileId: string, revision: number) =>
      and(
        eq(sourceRevisions.brandId, brandId),
        eq(sourceRevisions.fileId, fileId),
        eq(sourceRevisions.revision, revision),
      );
    const age = (fileId: string, revision: number, minutes: number) => {
      const then = new Date(Date.now() - minutes * 60_000);
      return db
        .update(sourceRevisions)
        .set({ createdAt: then, updatedAt: then })
        .where(revisionIs(fileId, revision));
    };
    await age(orphan.file.id, 1, 15);
    await age(first.file.id, 2, 14);
    await age(first.file.id, 3, 7);

    const orphanKey = checkLink(orphan.upload_url, orphan.expires_in, brandId, orphan.file.id, 1);
    const staleKey = checkLink(stale.upload_url, stale.expires_in, brandId, first.file.id, 2);
    const storage = app.get(SourceStorageProvider);
    const repository = app.get(SourcesRepository);
    const attempts: string[] = [];
    const cleanup = new AbandonedUploadCleanup(
      repository,
      {
        remove: async (key) => {
          if (key === orphanKey && !attempts.includes(key)) {
            attempts.push(key);
            throw new Error('Mock S3 failure');
          }
          attempts.push(key);
          await storage.remove(key);
        },
      },
      config,
      { error: () => undefined },
    );
    await repository.transaction(async (tx) => {
      await repository.lockRevision(brandId, first.file.id, 2, tx);
      await cleanup.sweep();
    });
    expect(attempts).toEqual([orphanKey]);
    await api().get(orphanPath).expect(404);
    expect(
      (
        await api()
          .post(`${revPath(orphanPath, 1)}/complete`)
          .expect(409)
      ).body,
    ).toMatchObject({
      error: { code: 'UPLOAD_ABANDONED' },
    });
    expect(await storage.readUpload(orphanKey)).toEqual({ bytes: pdf });

    await db
      .update(sourceRevisions)
      .set({ updatedAt: new Date(Date.now() - config.UPLOAD_CLEANUP_INTERVAL_MS - 1000) })
      .where(revisionIs(orphan.file.id, 1));
    await cleanup.sweep();
    await cleanup.sweep();
    expect(attempts.filter((key) => key === orphanKey)).toHaveLength(2);
    expect(attempts.filter((key) => key === staleKey)).toHaveLength(1);
    await assertRemoved(orphanKey);
    await assertRemoved(staleKey);
    expect(
      (await db.select().from(sourceRevisions).where(revisionIs(orphan.file.id, 1)))[0],
    ).toMatchObject({
      processingState: 'abandoned',
      uploadKey: null,
    });
    const detail = fileDetail.parse((await api().get(filePath).expect(200)).body);
    expect(detail.file.current_revision).toBe(1);
    expect(
      detail.revisions.map(({ revision, processing_state }) => [revision, processing_state]),
    ).toEqual([
      [3, 'pending'],
      [1, 'stored'],
    ]);
    expect(fileList.parse((await api().get(files(brandId)).expect(200)).body).files).toEqual([
      { id: first.file.id },
    ]);
    await assertDownload(brandId, first.file.id, 1, pdf);
    expect((await beginReplacement()).revision.revision).toBe(4);
  });

  it('limits a cleanup sweep to 20 revisions and picks up the rest on the next sweep', async () => {
    const brandId = await createBrand();
    const first = await create(brandId);
    const db = app.get<Db>(DATABASE);
    const then = new Date(Date.now() - 15 * 60_000);
    const fileId = first.file.id;
    const expired = Array.from({ length: 21 }, (_, index) => ({
      brandId,
      fileId,
      revision: index + 2,
      originalFilename: 'Test upload.pdf',
      sizeBytes: pdf.length,
      sha256: sha256(pdf),
      uploadKey: `brands/${brandId}/files/${fileId}/${randomUUID()}`,
      s3Key: `brands/${brandId}/files/${fileId}/${randomUUID()}`,
      processingState: 'pending' as const,
      createdAt: then,
      updatedAt: then,
    }));
    await db.insert(sourceRevisions).values(expired);
    const removed: string[] = [];
    const cleanup = new AbandonedUploadCleanup(
      app.get(SourcesRepository),
      {
        remove: (key) => {
          removed.push(key);
          return Promise.resolve();
        },
      },
      config,
      { error: () => undefined },
    );
    // Each abandoned revision removes its staging key and its published key.
    await cleanup.sweep();
    expect(removed).toHaveLength(40);
    await cleanup.sweep();
    expect(new Set(removed)).toEqual(
      new Set(expired.flatMap(({ uploadKey, s3Key }) => [uploadKey, s3Key])),
    );
    await cleanup.sweep();
    expect(removed).toHaveLength(42);
  });

  it('reads and publishes the upload before locking the file and revision', async () => {
    const brandId = await createBrand();
    const created = await create(brandId);
    const fileId = created.file.id;
    await put(created.upload_url, pdf);
    const db = app.get<Db>(DATABASE);
    const storage = app.get(SourceStorageProvider);
    // NOWAIT fails at once when another transaction holds the row lock.
    const unlocked = () =>
      db.transaction(async (tx) => {
        await tx.execute(
          sql`select 1 from source_files where brand_id = ${brandId} and id = ${fileId} for update nowait`,
        );
        await tx.execute(
          sql`select 1 from source_revisions where brand_id = ${brandId} and file_id = ${fileId} for update nowait`,
        );
      });
    const checks: Promise<void>[] = [];
    const { jest } = import.meta;
    for (const method of ['readUpload', 'store'] as const) {
      const original = storage[method].bind(storage) as (...args: unknown[]) => Promise<unknown>;
      jest.spyOn(storage, method).mockImplementation(async (...args: unknown[]) => {
        const check = unlocked();
        checks.push(check);
        await check;
        return original(...args) as never;
      });
    }
    try {
      await api()
        .post(`${revPath(`${files(brandId)}/${fileId}`, 1)}/complete`)
        .expect(200);
    } finally {
      jest.restoreAllMocks();
    }
    expect(checks).toHaveLength(2);
    await Promise.all(checks);
    await assertDownload(brandId, fileId, 1, pdf);
  });

  it('removes the published object as well as the staging object of an abandoned upload', async () => {
    const brandId = await createBrand();
    const created = await create(brandId);
    const fileId = created.file.id;
    const stagingKey = checkLink(created.upload_url, created.expires_in, brandId, fileId, 1);
    await put(created.upload_url, pdf);
    const db = app.get<Db>(DATABASE);
    const revision = and(eq(sourceRevisions.brandId, brandId), eq(sourceRevisions.fileId, fileId));
    const [row] = await db.select().from(sourceRevisions).where(revision);
    const publishedKey = row?.s3Key;
    if (!publishedKey) throw new Error('The revision has no published key');
    // A completion published the bytes, then its transaction failed and it was never retried.
    const storage = app.get(SourceStorageProvider);
    await storage.store(publishedKey, pdf, 'application/pdf');
    const expired = new Date(Date.now() - 15 * 60_000);
    await db
      .update(sourceRevisions)
      .set({ createdAt: expired, updatedAt: expired })
      .where(revision);

    await new AbandonedUploadCleanup(app.get(SourcesRepository), storage, config, {
      error: () => undefined,
    }).sweep();
    await assertRemoved(stagingKey);
    await assertRemoved(publishedKey);
    expect((await db.select().from(sourceRevisions).where(revision))[0]).toMatchObject({
      processingState: 'abandoned',
      uploadKey: null,
      s3Key: publishedKey,
    });
  });

  it('removes the published copy when the revision is abandoned while it is published', async () => {
    const brandId = await createBrand();
    const created = await create(brandId);
    const fileId = created.file.id;
    const stagingKey = checkLink(created.upload_url, created.expires_in, brandId, fileId, 1);
    await put(created.upload_url, pdf);
    const db = app.get<Db>(DATABASE);
    const storage = app.get(SourceStorageProvider);
    const published: string[] = [];
    const store = storage.store.bind(storage);
    const { jest } = import.meta;
    jest.spyOn(storage, 'store').mockImplementation(async (key, bytes, mime) => {
      await store(key, bytes, mime);
      published.push(key);
      // The cleanup sweep abandons the revision between publishing and the locked check.
      await db
        .update(sourceRevisions)
        .set({ processingState: 'abandoned' })
        .where(and(eq(sourceRevisions.brandId, brandId), eq(sourceRevisions.fileId, fileId)));
    });
    try {
      const response = await api()
        .post(`${revPath(`${files(brandId)}/${fileId}`, 1)}/complete`)
        .expect(409);
      expect(response.body).toMatchObject({ error: { code: 'UPLOAD_ABANDONED' } });
    } finally {
      jest.restoreAllMocks();
    }
    expect(published).toHaveLength(1);
    await assertRemoved(published[0] ?? '');
    // The staging object stays for the cleanup sweep, which owns abandoned uploads.
    expect(await storage.readUpload(stagingKey)).toEqual({ bytes: pdf });
  });

  it('verifies direct uploads, preserves earlier revisions, and archives and restores the file', async () => {
    const brandId = await createBrand();
    const first = await create(brandId);
    const fileId = first.file.id;
    const filePath = `${files(brandId)}/${fileId}`;
    const firstRevision = revPath(filePath, 1);
    const stagingKey = checkLink(first.upload_url, first.expires_in, brandId, fileId, 1);
    expect(first.file.current_revision).toBeNull();
    expect(first.revision.original_filename).toBe('Price list');
    expect(first.revision.processing_state).toBe('pending');
    await api().get(`${firstRevision}/download`).expect(409);
    await api().post(`${firstRevision}/complete`).expect(409);
    await put(first.upload_url, pdf);
    const completions = await Promise.all([
      api().post(`${firstRevision}/complete`).expect(200),
      api().post(`${firstRevision}/complete`).expect(200),
    ]);
    for (const response of completions)
      expect(revisionDetail.parse(response.body)).toEqual({
        revision: 1,
        processing_state: 'stored',
        mime_type: 'application/pdf',
      });
    await assertRemoved(stagingKey);
    expect((await assertDownload(brandId, fileId, 1, pdf)) !== stagingKey).toBe(true);

    // Replay a still-valid PUT after completion. The verified download stays unchanged.
    await put(first.upload_url, replacement);
    await assertDownload(brandId, fileId, 1, pdf);
    await api().post(`${firstRevision}/complete`).expect(200);
    await assertRemoved(stagingKey);

    await api()
      .post(`${filePath}/revisions`)
      .send({ expected_revision: null, ...uploadBody(replacement) })
      .expect(409);
    const second = upload.parse(
      (
        await api()
          .post(`${filePath}/revisions`)
          .send({ expected_revision: 1, ...uploadBody(replacement) })
          .expect(201)
      ).body,
    );
    expect(second.file.current_revision).toBe(1);
    expect(second.revision.revision).toBe(2);
    checkLink(second.upload_url, second.expires_in, brandId, fileId, 2);
    await put(second.upload_url, replacement);
    await api()
      .post(`${revPath(filePath, 2)}/complete`)
      .expect(200);
    const detail = fileDetail.parse((await api().get(filePath).expect(200)).body);
    expect(detail.file.current_revision).toBe(2);
    expect(detail.revisions).toEqual([
      { revision: 2, processing_state: 'stored', mime_type: 'text/plain' },
      { revision: 1, processing_state: 'stored', mime_type: 'application/pdf' },
    ]);
    await assertDownload(brandId, fileId, 1, pdf);
    await assertDownload(brandId, fileId, 2, replacement);

    await api().post(`${filePath}/archive`).expect(200);
    await api().post(`${filePath}/archive`).expect(200);
    expect(fileList.parse((await api().get(files(brandId)).expect(200)).body).files).toEqual([]);
    expect(
      fileList.parse(
        (
          await api()
            .get(`${files(brandId)}?archived=true`)
            .expect(200)
        ).body,
      ).files,
    ).toEqual([{ id: fileId }]);
    expect(fileDetail.parse((await api().get(filePath).expect(200)).body).revisions).toHaveLength(
      2,
    );
    await assertDownload(brandId, fileId, 1, pdf);
    await api()
      .post(`${filePath}/revisions`)
      .send({ expected_revision: 2, ...uploadBody(pdf) })
      .expect(409);
    await api().post(`${filePath}/restore`).expect(200);
    expect(
      fileList.parse(
        (
          await api()
            .get(`${files(brandId)}?archived=false`)
            .expect(200)
        ).body,
      ).files,
    ).toEqual([{ id: fileId }]);
    await api()
      .get(`${files(brandId)}?archived=yes`)
      .expect(400);
  });

  it.each([
    ['UPLOAD_CHECKSUM_MISMATCH', pdf, Buffer.from('%PDF-2.0\n'), 422],
    ['UNSUPPORTED_FILE_TYPE', png, png, 422],
    ['UPLOAD_SIZE_MISMATCH', pdf, replacement, 422],
    ['FILE_TOO_LARGE', pdf, Buffer.alloc(MAX_FILE_BYTES + 1, 'x'), 413],
  ] as const)(
    'deletes the rejected S3 object for %s and keeps the revision pending',
    async (code, declared, bytes, status) => {
      const brandId = await createBrand();
      const result = await create(brandId, declared);
      const fileId = result.file.id;
      const filePath = `${files(brandId)}/${fileId}`;
      const key = checkLink(result.upload_url, result.expires_in, brandId, fileId, 1);
      await put(result.upload_url, bytes);
      await api()
        .post(`${revPath(filePath, 1)}/complete`)
        .expect(status)
        .expect(({ body }) => {
          expect(z.object({ error: z.object({ code: z.string() }) }).parse(body).error.code).toBe(
            code,
          );
        });
      await assertRemoved(key);
      const detail = fileDetail.parse((await api().get(filePath).expect(200)).body);
      expect(detail.file.current_revision).toBeNull();
      expect(detail.revisions).toEqual([
        { revision: 1, processing_state: 'pending', mime_type: null },
      ]);
      if (code === 'UPLOAD_CHECKSUM_MISMATCH') {
        await put(result.upload_url, declared);
        await api()
          .post(`${revPath(filePath, 1)}/complete`)
          .expect(200);
      }
    },
  );

  it('allocates distinct revisions concurrently and keeps the newest stored revision after late completion', async () => {
    const brandId = await createBrand();
    const first = await create(brandId, png, 'photo');
    const filePath = `${files(brandId)}/${first.file.id}`;
    const replace = () =>
      api()
        .post(`${filePath}/revisions`)
        .send({ expected_revision: null, ...uploadBody(png) })
        .expect(201);
    const pending = (await Promise.all([replace(), replace()]))
      .map(({ body }) => upload.parse(body))
      .sort((a, b) => b.revision.revision - a.revision.revision);
    expect(pending.map(({ revision }) => revision.revision)).toEqual([3, 2]);
    for (const item of [...pending, first]) {
      await put(item.upload_url, png);
      await api()
        .post(`${revPath(filePath, item.revision.revision)}/complete`)
        .expect(200);
    }
    const detail = fileDetail.parse((await api().get(filePath).expect(200)).body);
    expect(detail.file.current_revision).toBe(3);
    expect(detail.revisions.map(({ mime_type }) => mime_type)).toEqual([
      'image/png',
      'image/png',
      'image/png',
    ]);
  });

  it('stores pasted note text and its byte length and checksum without an object', async () => {
    const brandId = await createBrand();
    const text = '  Notes with café and 🗒️\n';
    const created = await api()
      .post(`/brands/${brandId}/notes`)
      .send({ name: ' Monday ', text })
      .expect(201);
    const body: unknown = created.body;
    const parsed = z
      .object({
        file: z.object({
          id: z.uuid(),
          name: z.string(),
          kind: z.string(),
          current_revision: z.number(),
        }),
        revisions: z.array(
          z.object({
            replacement_text: z.string(),
            size_bytes: z.number(),
            sha256: z.string(),
            mime_type: z.string(),
          }),
        ),
      })
      .parse(body);
    expect(parsed.file).toMatchObject({ name: 'Monday', kind: 'note', current_revision: 1 });
    expect(parsed.revisions).toEqual([
      {
        replacement_text: text,
        size_bytes: Buffer.byteLength(text),
        sha256: sha256(Buffer.from(text)),
        mime_type: 'text/plain',
      },
    ]);
    const path = `${files(brandId)}/${parsed.file.id}`;
    expect((await api().get(path).expect(200)).body).toEqual(body);
    await api()
      .get(`${revPath(path, 1)}/download`)
      .expect(409);
    await api()
      .post(`${revPath(path, 1)}/complete`)
      .expect(409);
    await api()
      .post(`${path}/revisions`)
      .send({ expected_revision: 1, ...uploadBody(pdf) })
      .expect(409);
    await api().post(`/brands/${brandId}/notes`).send({ name: 'Blank', text: '  ' }).expect(400);
  });

  it('returns 404 for cross-brand and unknown records and enforces brand ownership in Postgres', async () => {
    const owner = await createBrand();
    const other = await createBrand();
    const unknown = randomUUID();
    const initial = await create(owner);
    const fileId = initial.file.id;
    const filePath = `${files(owner)}/${fileId}`;
    const foreignPath = `${files(other)}/${fileId}`;
    await put(initial.upload_url, pdf);
    await api()
      .post(`${revPath(foreignPath, 1)}/complete`)
      .expect(404);
    await api()
      .post(`${revPath(filePath, 1)}/complete`)
      .expect(200);
    expect(fileList.parse((await api().get(files(other)).expect(200)).body).files).toEqual([]);
    for (const path of [
      foreignPath,
      `${files(owner)}/${randomUUID()}`,
      `${files(unknown)}/${fileId}`,
    ]) {
      await api().get(path).expect(404);
      await api()
        .post(`${path}/revisions`)
        .send({ expected_revision: 1, ...uploadBody(pdf) })
        .expect(404);
      await api()
        .get(`${revPath(path, 1)}/download`)
        .expect(404);
      await api().post(`${path}/archive`).expect(404);
      await api().post(`${path}/restore`).expect(404);
    }
    await api()
      .get(`${revPath(filePath, 99)}/download`)
      .expect(404);
    await api()
      .post(`${revPath(filePath, 99)}/complete`)
      .expect(404);
    await api().get(`${filePath}/revisions/2147483648/download`).expect(404);
    await api().get(files(unknown)).expect(404);
    await api()
      .post(files(unknown))
      .send({ name: 'Unknown', kind: 'document', ...uploadBody(pdf) })
      .expect(404);
    await api()
      .post(`/brands/${unknown}/notes`)
      .send({ name: 'Unknown', text: 'Example' })
      .expect(404);
    await api().post(`${filePath}/archive`).expect(200);
    expect(
      fileList.parse(
        (
          await api()
            .get(`${files(other)}?archived=true`)
            .expect(200)
        ).body,
      ).files,
    ).toEqual([]);
    const db = app.get<Db>(DATABASE);
    await expect(
      db.insert(sourceRevisions).values({
        brandId: other,
        fileId,
        revision: 5,
        mimeType: 'text/plain',
        sizeBytes: 1,
        sha256: sha256(Buffer.from('x')),
        processingState: 'stored',
        replacementText: 'x',
      }),
    ).rejects.toMatchObject({
      cause: { code: '23503', constraint: 'source_revisions_brand_file_fk' },
    });
  });

  it('validates usage choices and atomically keeps the accepted revisions under concurrent saves', async () => {
    const brandId = await createBrand();
    const initial = await create(brandId, png, 'photo');
    const fileId = initial.file.id;
    const revisionPath = revPath(`${files(brandId)}/${fileId}`, 1);
    const usagePath = `${revisionPath}/usage`;
    await api().get(usagePath).expect(200, { usage: null, ai_people_present: null });
    await api()
      .put(usagePath)
      .send(referenceOnly)
      .expect(409)
      .expect(({ body }) => {
        expect(body).toMatchObject({ error: { code: 'UPLOAD_PENDING' } });
      });
    await put(initial.upload_url, png);
    await api().post(`${revisionPath}/complete`).expect(200);

    const forPosts = {
      ...referenceOnly,
      decision: 'use_in_posts',
      rights_confirmed: true,
      people_present: true,
      people_consent: 'yes',
    };
    for (const input of [
      { ...forPosts, rights_confirmed: false },
      { ...forPosts, people_consent: 'unknown' },
      { ...forPosts, people_consent: 'no' },
      { ...forPosts, people_consent: null },
      { ...forPosts, people_present: null, people_consent: null },
      { ...forPosts, reuse: 'unsafe\u0000text' },
      { ...forPosts, expected_revision: undefined },
    ]) {
      await api().put(usagePath).send(input).expect(400);
    }
    expect(await queue(brandId)).toEqual([{ id: fileId }]);

    const createUsage = () =>
      api()
        .put(usagePath)
        .send({ ...forPosts, reuse: '  Full photo  ', avoid: 'Cropping' });
    const creates = await Promise.all([createUsage(), createUsage()]);
    expect(creates.map(({ status }) => status).sort()).toEqual([200, 409]);
    const created: unknown = creates.find(({ status }) => status === 200)?.body;
    expect(created).toMatchObject({
      brand_id: brandId,
      file_id: fileId,
      source_revision: 1,
      revision: 1,
      decision: 'use_in_posts',
      people_present: true,
      people_consent: 'yes',
      reuse: 'Full photo',
      avoid: 'Cropping',
    });
    expect(creates.find(({ status }) => status === 409)?.body).toMatchObject({
      error: { code: 'REVISION_CONFLICT' },
    });
    await api().get(usagePath).expect(200, { usage: created, ai_people_present: null });
    expect(await queue(brandId)).toEqual([]);

    const update = () =>
      api()
        .put(usagePath)
        .send({
          ...referenceOnly,
          expected_revision: 1,
          people_present: true,
          people_consent: 'unknown',
        });
    const updates = await Promise.all([update(), update()]);
    expect(updates.map(({ status }) => status).sort()).toEqual([200, 409]);
    expect(updates.find(({ status }) => status === 409)?.body).toMatchObject({
      error: { code: 'REVISION_CONFLICT' },
    });
    const updated: unknown = updates.find(({ status }) => status === 200)?.body;
    expect(updated).toMatchObject({
      revision: 2,
      decision: 'reference_only',
      rights_confirmed: false,
      people_present: true,
      people_consent: 'unknown',
      reuse: null,
      avoid: null,
    });
    await api().get(usagePath).expect(200, { usage: updated, ai_people_present: null });

    const db = app.get<Db>(DATABASE);
    const history = await db
      .select()
      .from(sourceUsageDecisionLog)
      .where(
        and(eq(sourceUsageDecisionLog.brandId, brandId), eq(sourceUsageDecisionLog.fileId, fileId)),
      )
      .orderBy(asc(sourceUsageDecisionLog.revision));
    expect(history).toMatchObject([
      {
        sourceRevision: 1,
        revision: 1,
        decision: 'use_in_posts',
        peopleConsent: 'yes',
        reuse: 'Full photo',
        avoid: 'Cropping',
      },
      {
        sourceRevision: 1,
        revision: 2,
        decision: 'reference_only',
        peopleConsent: 'unknown',
        reuse: null,
        avoid: null,
      },
    ]);
  });

  it('queues only active files with an undecided stored current revision, newest first', async () => {
    const brandId = await createBrand();
    const first = await create(brandId);
    const fileId = first.file.id;
    const filePath = `${files(brandId)}/${fileId}`;
    const firstPath = revPath(filePath, 1);
    expect(await queue(brandId)).toEqual([]);
    await put(first.upload_url, pdf);
    await api().post(`${firstPath}/complete`).expect(200);
    expect(await queue(brandId)).toEqual([{ id: fileId }]);
    const firstDecision: unknown = (
      await api()
        .put(`${firstPath}/usage`)
        .send({ ...referenceOnly, decision: 'use_in_posts', rights_confirmed: true })
        .expect(200)
    ).body;
    expect(await queue(brandId)).toEqual([]);

    const note = fileDetail.parse(
      (
        await api()
          .post(`/brands/${brandId}/notes`)
          .send({ name: 'New note', text: 'A note' })
          .expect(201)
      ).body,
    );
    const noteFile = { id: note.file.id };
    const second = upload.parse(
      (
        await api()
          .post(`${filePath}/revisions`)
          .send({ expected_revision: 1, ...uploadBody(replacement) })
          .expect(201)
      ).body,
    );
    const secondPath = revPath(filePath, 2);
    expect(await queue(brandId)).toEqual([noteFile]);
    await put(second.upload_url, replacement);
    await api().post(`${secondPath}/complete`).expect(200);
    expect(await queue(brandId)).toEqual([noteFile, { id: fileId }]);
    await api().get(`${secondPath}/usage`).expect(200, { usage: null, ai_people_present: null });
    await api()
      .get(`${firstPath}/usage`)
      .expect(200, { usage: firstDecision, ai_people_present: null });

    await api().post(`${filePath}/archive`).expect(200);
    expect(await queue(brandId)).toEqual([noteFile]);
    await api()
      .get(`${firstPath}/usage`)
      .expect(200, { usage: firstDecision, ai_people_present: null });
    await api().post(`${filePath}/restore`).expect(200);
    expect(await queue(brandId)).toEqual([noteFile, { id: fileId }]);
    await api()
      .put(`${secondPath}/usage`)
      .send({ ...referenceOnly, decision: 'do_not_use' })
      .expect(200)
      .expect(({ body }) => {
        expect(body).toMatchObject({ source_revision: 2, revision: 1 });
      });
    expect(await queue(brandId)).toEqual([noteFile]);
    await api()
      .get(`${firstPath}/usage`)
      .expect(200, { usage: firstDecision, ai_people_present: null });
  });

  it('isolates both undecided files and saved decisions by brand and returns 404 for unknown targets', async () => {
    const owner = await createBrand();
    const other = await createBrand();
    const unknown = randomUUID();
    const note = fileDetail.parse(
      (
        await api()
          .post(`/brands/${owner}/notes`)
          .send({ name: 'Private note', text: 'A note' })
          .expect(201)
      ).body,
    );
    const fileId = note.file.id;
    expect(await queue(owner)).toEqual([{ id: fileId }]);
    expect(await queue(other)).toEqual([]);
    await api().get(queuePath(unknown)).expect(404);
    await api()
      .put(`${revPath(`${files(owner)}/${fileId}`, 1)}/usage`)
      .send(referenceOnly)
      .expect(200);
    for (const path of [
      `${revPath(`${files(other)}/${fileId}`, 1)}/usage`,
      `${revPath(`${files(unknown)}/${fileId}`, 1)}/usage`,
      `${revPath(`${files(owner)}/${randomUUID()}`, 1)}/usage`,
      `${revPath(`${files(owner)}/${fileId}`, 2)}/usage`,
    ]) {
      await api().get(path).expect(404);
      await api().put(path).send(referenceOnly).expect(404);
    }

    const db = app.get<Db>(DATABASE);
    await expect(
      db.insert(sourceUsageDecisions).values({
        brandId: other,
        fileId,
        sourceRevision: 1,
        revision: 1,
        decision: 'reference_only',
        rightsConfirmed: false,
      }),
    ).rejects.toMatchObject({
      cause: { code: '23503', constraint: 'source_usage_decisions_brand_file_revision_fk' },
    });
  });
});
