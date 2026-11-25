import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { HeadObjectCommand } from '@aws-sdk/client-s3';
import { and, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { z } from 'zod';
import { parseConfig } from '../../src/config/config.js';
import { sourceRevisions } from '../../src/db/schema/sources.js';
import { sha256 } from '../../src/sources/sources.rules.js';
import { apiSchemaErrors } from '../api-schema-validator.js';
import type { ApiSchemaName } from '../../src/openapi/api-schemas.js';
import { cleanSourceObjects, sourceTestStorage } from '../source-storage.js';
import { processing } from '../ingestion-http.js';
import { PipelineHarness, poll } from './harness.js';

const json = (body: unknown, method = 'POST'): RequestInit => ({
  method,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

async function responseBody(response: Response, status: number, schema: ApiSchemaName) {
  expect(response.status).toBe(status);
  const body: unknown = await response.json();
  expect(apiSchemaErrors(schema, body)).toEqual([]);
  return body;
}

it('uploads, reviews and downloads a verified file through the built API and real S3', async () => {
  const config = parseConfig(process.env);
  const storage = sourceTestStorage(config);
  const harness = new PipelineHarness();
  let brandId: string | undefined;
  try {
    await harness.start();
    await harness.startWorker();
    const brand = await harness.apiRequest(
      '/brands',
      json({ name: `Sources E2E ${randomUUID()}` }),
    );
    brandId = z.object({ id: z.uuid() }).parse(await responseBody(brand, 201, 'api-brand')).id;
    const files = `/brands/${brandId}/files`;
    const bytes = Buffer.from('%PDF-1.7\n');
    const started = await harness.apiRequest(
      files,
      json({
        name: 'Example source',
        kind: 'document',
        original_filename: 'example.bin',
        size_bytes: bytes.length,
        sha256: sha256(bytes),
      }),
    );
    const source = z
      .object({
        file: z.object({ id: z.uuid() }),
        upload_url: z.url(),
      })
      .parse(await responseBody(started, 201, 'api-source-upload'));
    const sent = await fetch(source.upload_url, {
      method: 'PUT',
      body: bytes,
      signal: AbortSignal.timeout(5000),
    });
    expect(sent.status).toBe(200);
    await sent.body?.cancel();
    const revision = `${files}/${source.file.id}/revisions/1`;
    const completed = await harness.apiRequest(`${revision}/complete`, { method: 'POST' });
    expect(await responseBody(completed, 200, 'api-source-revision')).toMatchObject({
      processing_state: 'stored',
      mime_type: 'application/pdf',
    });
    const queuePath = `/brands/${brandId}/review-queue/files`;
    const reviewQueue = await harness.apiRequest(queuePath);
    expect(await responseBody(reviewQueue, 200, 'api-source-review-queue')).toMatchObject({
      files: [{ id: source.file.id, current_revision: 1, ai_people_present: null }],
    });
    const usagePath = `${revision}/usage`;
    const undecided = await harness.apiRequest(usagePath);
    expect(await responseBody(undecided, 200, 'api-source-usage')).toEqual({
      usage: null,
      ai_people_present: null,
    });
    const saved = await harness.apiRequest(
      usagePath,
      json({ expected_revision: null, decision: 'use_in_posts', rights_confirmed: true }, 'PUT'),
    );
    const decision = await responseBody(saved, 200, 'api-source-usage-decision');
    expect(decision).toMatchObject({ source_revision: 1, revision: 1, decision: 'use_in_posts' });
    const reviewed = await harness.apiRequest(usagePath);
    expect(await responseBody(reviewed, 200, 'api-source-usage')).toEqual({
      usage: decision,
      ai_people_present: null,
    });
    const emptyQueue = await harness.apiRequest(queuePath);
    expect(await responseBody(emptyQueue, 200, 'api-source-review-queue')).toEqual({ files: [] });

    const link = await harness.apiRequest(`${revision}/download`);
    const { download_url } = z
      .object({ download_url: z.url() })
      .parse(await responseBody(link, 200, 'api-source-download'));
    const downloaded = await fetch(download_url, { signal: AbortSignal.timeout(5000) });
    expect(downloaded.status).toBe(200);
    expect(Buffer.from(await downloaded.arrayBuffer())).toEqual(bytes);
    const id = brandId;
    expect(
      await poll(
        () => processing(harness, id, source.file.id),
        (file) => file?.state === 'ready_for_review',
        8000,
      ),
    ).toMatchObject({ revision: 1, step: 'extract_evidence', error_reason: null });
    expect(
      await responseBody(
        await harness.apiRequest(`${revision}/passages`),
        200,
        'api-source-passages',
      ),
    ).toMatchObject({
      passages: [{ label: 1, language: 'en' }],
    });
    expect(
      await responseBody(
        await harness.apiRequest(`${revision}/evidence`),
        200,
        'api-source-evidence',
      ),
    ).toMatchObject({
      items: [
        { status: 'proposed', passage: 1, quote: expect.stringContaining('returns') as unknown },
      ],
    });
  } finally {
    try {
      if (brandId) await cleanSourceObjects(storage, config.S3_BUCKET, brandId);
    } finally {
      storage.destroy();
      await harness.stop();
    }
  }
});

it('cleans up an abandoned first upload from the built worker', async () => {
  const config = parseConfig(process.env);
  const pool = new Pool({ connectionString: config.DATABASE_URL });
  const db = drizzle(pool);
  const storage = sourceTestStorage(config);
  const harness = new PipelineHarness();
  let brandId: string | undefined;
  try {
    await harness.start();
    const brand = await harness.apiRequest(
      '/brands',
      json({ name: `Cleanup E2E ${randomUUID()}` }),
    );
    const { id } = z.object({ id: z.uuid() }).parse(await responseBody(brand, 201, 'api-brand'));
    brandId = id;
    const files = `/brands/${id}/files`;
    const bytes = Buffer.from('Staging only.');
    const source = z.object({ file: z.object({ id: z.uuid() }), upload_url: z.url() }).parse(
      await responseBody(
        await harness.apiRequest(
          files,
          json({
            name: 'Unfinished upload',
            kind: 'document',
            size_bytes: bytes.length,
            sha256: sha256(bytes),
          }),
        ),
        201,
        'api-source-upload',
      ),
    );
    const sent = await fetch(source.upload_url, {
      method: 'PUT',
      body: bytes,
      signal: AbortSignal.timeout(5000),
    });
    expect(sent.status).toBe(200);
    await sent.body?.cancel();

    const target = and(
      eq(sourceRevisions.brandId, id),
      eq(sourceRevisions.fileId, source.file.id),
      eq(sourceRevisions.revision, 1),
    );
    const timestamp = sql`now() - interval '15 minutes'`;
    const [staging] = await db
      .update(sourceRevisions)
      .set({ createdAt: timestamp, updatedAt: timestamp })
      .where(target)
      .returning({ key: sourceRevisions.uploadKey });
    if (!staging?.key) throw new Error('Staging key is missing');

    await harness.startWorker({ UPLOAD_CLEANUP_INTERVAL_MS: '100' });
    await poll(
      async () => (await db.select().from(sourceRevisions).where(target))[0],
      (row) => row?.processingState === 'abandoned' && row.uploadKey === null,
      8000,
    );
    await expect(
      storage.send(new HeadObjectCommand({ Bucket: config.S3_BUCKET, Key: staging.key })),
    ).rejects.toMatchObject({ $metadata: { httpStatusCode: 404 } });
    expect(
      await responseBody(await harness.apiRequest(files), 200, 'api-source-file-list'),
    ).toEqual({ files: [] });
    const complete = await harness.apiRequest(`${files}/${source.file.id}/revisions/1/complete`, {
      method: 'POST',
    });
    expect(await responseBody(complete, 409, 'api-error')).toMatchObject({
      error: { code: 'UPLOAD_ABANDONED' },
    });
  } finally {
    try {
      await harness.stop();
      if (brandId) await cleanSourceObjects(storage, config.S3_BUCKET, brandId);
    } finally {
      storage.destroy();
      await pool.end();
    }
  }
});
