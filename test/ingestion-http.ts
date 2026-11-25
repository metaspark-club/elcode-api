import { z } from 'zod';
import type { ApiSchemaName } from '../src/openapi/api-schemas.js';
import { sha256 } from '../src/sources/sources.rules.js';
import { apiSchemaErrors } from './api-schema-validator.js';
import type { PipelineHarness } from './e2e/harness.js';

export function postJson(input: unknown): RequestInit {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  };
}

export async function contractBody(response: Response, status: number, schema: ApiSchemaName) {
  expect(response.status).toBe(status);
  const body: unknown = await response.json();
  expect(apiSchemaErrors(schema, body)).toEqual([]);
  return body;
}

export async function ingestionBrand(harness: PipelineHarness, name: string) {
  return z
    .object({ id: z.uuid() })
    .parse(
      await contractBody(await harness.apiRequest('/brands', postJson({ name })), 201, 'api-brand'),
    ).id;
}

export function uploadDocument(
  harness: PipelineHarness,
  brandId: string,
  original_filename: string,
  bytes: Buffer,
  previous?: { fileId: string; revision: number },
) {
  return uploadSource(harness, brandId, 'document', original_filename, bytes, previous);
}

export function uploadPhoto(
  harness: PipelineHarness,
  brandId: string,
  originalFilename: string,
  bytes: Buffer,
  previous?: { fileId: string; revision: number },
) {
  return uploadSource(harness, brandId, 'photo', originalFilename, bytes, previous);
}

async function uploadSource(
  harness: PipelineHarness,
  brandId: string,
  kind: 'document' | 'photo',
  original_filename: string,
  bytes: Buffer,
  previous?: { fileId: string; revision: number },
) {
  const path = previous ? `/files/${previous.fileId}/revisions` : '/files';
  const body = {
    original_filename,
    size_bytes: bytes.length,
    sha256: sha256(bytes),
    ...(previous ? { expected_revision: previous.revision } : { name: original_filename, kind }),
  };
  const upload = z
    .object({
      file: z.object({ id: z.uuid() }),
      revision: z.object({ id: z.uuid(), revision: z.number() }),
      upload_url: z.url(),
    })
    .parse(
      await contractBody(
        await harness.requestBrand(brandId, path, postJson(body)),
        201,
        'api-source-upload',
      ),
    );
  const sent = await fetch(upload.upload_url, {
    method: 'PUT',
    body: new Uint8Array(bytes),
    signal: AbortSignal.timeout(5000),
  });
  expect(sent.status).toBe(200);
  await sent.body?.cancel();
  const fileId = upload.file.id;
  const { revision, id: revisionId } = upload.revision;
  const revisionPath = `/files/${fileId}/revisions/${String(revision)}`;
  const complete = () =>
    harness.requestBrand(brandId, `${revisionPath}/complete`, { method: 'POST' });
  await contractBody(await complete(), 200, 'api-source-revision');
  return { fileId, revision, revisionId, revisionPath, complete };
}

export async function processing(harness: PipelineHarness, brandId: string, fileId: string) {
  const value = await contractBody(
    await harness.requestBrand(brandId, '/processing'),
    200,
    'api-processing-list',
  );
  return z
    .object({
      files: z.array(
        z.object({
          file_id: z.uuid(),
          revision: z.number(),
          state: z.string(),
          step: z.string().nullable(),
          error_reason: z.string().nullable(),
          page_count: z.number().nullable(),
          text_coverage: z.number().nullable(),
          warning: z.string().nullable(),
        }),
      ),
    })
    .parse(value)
    .files.find(({ file_id }) => file_id === fileId);
}
