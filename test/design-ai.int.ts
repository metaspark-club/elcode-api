import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Server } from 'node:http';
import type { INestApplication, INestApplicationContext } from '@nestjs/common';
import { fixtures } from '@elcode-org/contracts';
import type { IngestionDescribePhotoOutput } from '@elcode-org/contracts';
import { NestApplicationContextOptions } from '@nestjs/common/interfaces/nest-application-context-options.interface.js';
import { NestFactory } from '@nestjs/core';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { OperationJobProcessor } from '../src/ai-integration/worker/operation-job.processor.js';
import { WorkerModule } from '../src/ai-integration/worker/worker.module.js';
import { createHttpApp } from '../src/bootstrap.js';
import { parseConfig } from '../src/config/config.js';
import { DATABASE } from '../src/db/db.js';
import type { Db } from '../src/db/db.js';
import { AiOperationsService } from '../src/ai-integration/ai-operations.service.js';
import { InputSnapshotsRepository } from '../src/ai-integration/input-snapshots.repository.js';
import { AiOperationsRepository } from '../src/ai-integration/ai-operations.repository.js';
import { generatedAssets } from '../src/db/schema/designs.js';
import { ingestionJobs, photoDescriptions } from '../src/db/schema/ingestion.js';
import { sourceUsageDecisions } from '../src/db/schema/source-usage.js';
import { sourceFiles, sourceRevisions } from '../src/db/schema/sources.js';
import { strategyPackageVersions } from '../src/db/schema/strategy.js';
import { SourceFileDesignAssetResolver } from '../src/designs/design-asset-resolver.js';
import { designAssetIds, validateDesignDocument } from '../src/designs/design-document.rules.js';
import { createMockAiApp } from '../src/mock-ai/bootstrap.js';
import { parseMockAiConfig } from '../src/mock-ai/config.js';
import { poll } from './e2e/harness.js';
import { contractBody, postJson } from './ingestion-http.js';

let api: INestApplication<Server> | undefined;
let mock: INestApplication<Server> | undefined;
let worker: INestApplicationContext | undefined;
let processor: OperationJobProcessor;
let db: Db;
let apiUrl: string;
const jobs: Promise<void>[] = [];

beforeAll(async () => {
  const mockConfig = parseMockAiConfig({
    ...process.env,
    LOG_LEVEL: 'silent',
    MOCK_AI_SUCCESS_DELAY_MS: '10',
    MOCK_AI_SLOW_DELAY_MS: '2000',
  });
  mock = await createMockAiApp(mockConfig);
  await mock.listen(0, '127.0.0.1');
  const config = parseConfig({
    ...process.env,
    LOG_LEVEL: 'silent',
    AI_SERVICE_URL: await mock.getUrl(),
    CONTENT_AI_SERVICE_URL: undefined,
  });
  api = await createHttpApp(config);
  await api.listen(0, '127.0.0.1');
  apiUrl = await api.getUrl();
  db = api.get<Db>(DATABASE);
  worker = await NestFactory.createApplicationContext(
    WorkerModule.register(config),
    Object.assign(new NestApplicationContextOptions(), { logger: false, abortOnError: false }),
  );
  processor = worker.get(OperationJobProcessor);
});

afterEach(async () => {
  const outcomes = await Promise.allSettled(jobs.splice(0));
  for (const outcome of outcomes)
    if (outcome.status === 'rejected') throw outcome.reason as unknown;
});

afterAll(async () => {
  await Promise.all([worker?.close(), api?.close(), mock?.close()]);
});

function requestBrand(brandId: string, path: string, init?: RequestInit) {
  return fetch(`${apiUrl}/brands/${brandId}${path}`, init);
}

async function createBrand() {
  const response = await fetch(`${apiUrl}/brands`, postJson({ name: `AI design ${randomUUID()}` }));
  return z.object({ id: z.uuid() }).parse(await contractBody(response, 201, 'api-brand')).id;
}

const runSchema = z.object({ operation_id: z.uuid(), state: z.string() }).loose();
const aiResult = z.object({
  run: runSchema.extend({ stage: z.string().nullable(), result: z.unknown() }).nullable(),
});
const draft = z.object({
  draft_revision: z.number(),
  document: z.looseObject({
    layers: z.array(
      z.looseObject({
        id: z.string(),
        role: z.string(),
        type: z.string(),
        props: z.record(z.string(), z.unknown()),
      }),
    ),
  }),
});

async function addPhoto(brandId: string) {
  const fileId = randomUUID();
  const s3Key = `brands/${brandId}/files/${fileId}/photo.png`;
  await db
    .insert(sourceFiles)
    .values({ id: fileId, brandId, name: 'Photo', kind: 'photo', currentRevision: 1 });
  const [photo] = await db
    .insert(sourceRevisions)
    .values({
      brandId,
      fileId,
      revision: 1,
      originalFilename: 'photo.png',
      mimeType: 'image/png',
      sizeBytes: 10,
      sha256: 'a'.repeat(64),
      uploadKey: randomUUID(),
      s3Key,
      processingState: 'stored',
    })
    .returning();
  if (!photo || !api) throw new Error('Expected a stored photo');
  await db.insert(sourceUsageDecisions).values({
    brandId,
    fileId,
    sourceRevision: 1,
    revision: 1,
    decision: 'use_in_posts',
    rightsConfirmed: true,
    peoplePresent: false,
  });
  const creator = api.get(AiOperationsService);
  const operation = await db.transaction(async (tx) =>
    creator.createInTransaction(
      brandId,
      {
        type: 'ingestion.describe_photo',
        requestId: randomUUID(),
        input: {},
        dependsOn: [],
        deadlineAt: new Date(Date.now() + 60_000),
      },
      tx,
    ),
  );
  await db.insert(ingestionJobs).values({
    brandId,
    fileId,
    revision: 1,
    operationId: operation.id,
    state: 'ready_for_review',
    step: 'describe_photo',
  });
  const output = fixtures['ingestion-describe-photo-output']?.valid[
    'happy-path'
  ] as IngestionDescribePhotoOutput;
  await db
    .insert(photoDescriptions)
    .values({ brandId, fileId, revision: 1, operationId: operation.id, output });
  return { fileId, revisionId: photo.id, assetId: `asset_${fileId}`, s3Key };
}

async function designAiPost(withCutout = false) {
  const brand = await createBrand();
  const photo = withCutout ? await addPhoto(brand) : undefined;
  await db.insert(strategyPackageVersions).values({
    brandId: brand,
    number: 1,
    content: { schema_version: 3, sections: [], gaps: [], facts: [], assets: [] },
  });
  const { id: postId } = z
    .object({ id: z.uuid() })
    .parse(
      await contractBody(
        await requestBrand(brand, '/posts', postJson({ name: 'Trial week', package_version: 1 })),
        201,
        'api-post',
      ),
    );
  const request = (path: string, init?: RequestInit) =>
    requestBrand(brand, `/posts/${postId}${path}`, init);
  const saveCaption = (revision: number, text: string) =>
    request('/caption', { ...postJson({ expected_revision: revision, text }), method: 'PUT' });
  expect((await saveCaption(0, 'Book a trial today.')).status).toBe(200);
  expect((await request('/caption/approve', postJson({ expected_revision: 1 }))).status).toBe(200);
  const read = async () =>
    z
      .object({ generation: runSchema })
      .parse(await contractBody(await request('/design/generation'), 200, 'api-design-generation'))
      .generation;
  const { generation } = z
    .object({ generation: runSchema })
    .parse(
      await contractBody(
        await request(
          '/design/generate',
          postJson(
            withCutout
              ? { background_mode: 'generate', template_preference: 'template_cutout_hero_v1' }
              : { background_mode: 'solid' },
          ),
        ),
        202,
        'api-design-generation',
      ),
    );
  // Dispatch exactly the submitted job. Other integration suites share the database outbox.
  await processor.run({ brandId: brand, operationId: generation.operation_id });
  expect((await read()).state).toBe('succeeded');

  const design = async () =>
    draft.parse(await contractBody(await request('/design'), 200, 'api-design-draft'));
  const readAi = async () =>
    aiResult.parse(await contractBody(await request('/design/ai/latest'), 200, 'api-design-ai-run'))
      .run;
  const startAi = async (kind: string, body: object, dispatch = true) => {
    const { run } = aiResult.parse(
      await contractBody(
        await request(`/design/ai/${kind}`, postJson(body)),
        202,
        'api-design-ai-run',
      ),
    );
    if (!run) throw new Error('Expected a started design edit run');
    if (dispatch) jobs.push(processor.run({ brandId: brand, operationId: run.operation_id }));
    return run;
  };
  const finishAi = () =>
    poll(readAi, (run) => run !== null && !['queued', 'running'].includes(run.state), 10_000, 50);
  const save = (revision: number, document: unknown) =>
    request('/design/draft', {
      ...postJson({ expected_revision: revision, document }),
      method: 'PUT',
    });
  return {
    brand,
    postId,
    request,
    read,
    design,
    saveCaption,
    save,
    startAi,
    readAi,
    finishAi,
    photo,
    generation,
  };
}

describe('AI design editing', () => {
  it('accepts a generated cut-out and registers a new mask for the web to apply', async () => {
    const visual = await designAiPost(true);
    const original = await visual.design();
    const layer = original.document.layers.find(({ role }) => role === 'cutout');
    if (!api || !visual.photo || !layer)
      throw new Error('Expected the photo and its cut-out layer');
    const photo = visual.photo;
    expect(layer.props).toMatchObject({
      asset_id: photo.assetId,
      mask_asset_id: expect.any(String) as unknown,
    });
    const resolver = api.get(SourceFileDesignAssetResolver);
    const render = async () => {
      const { document } = validateDesignDocument((await visual.design()).document, visual.postId);
      return resolver.assetsForRender(visual.brand, designAssetIds(document));
    };
    expect(await render()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ assetId: photo.assetId, mimeType: 'image/png' }),
        expect.objectContaining({ assetId: layer.props.mask_asset_id, mimeType: 'image/png' }),
      ]),
    );
    const start = await visual.startAi('remove-background', {
      draft_revision: 1,
      layer_id: layer.id,
    });
    const done = await visual.finishAi();
    expect(done).toMatchObject({
      kind: 'remove_background',
      state: 'succeeded',
      stale: false,
      result: {
        layer_id: layer.id,
        mask_asset_id: expect.any(String) as unknown,
        warnings: expect.any(Array) as unknown,
      },
    });
    const { mask_asset_id } = z.object({ mask_asset_id: z.string() }).parse(done?.result);
    const operations = api.get(AiOperationsRepository);
    const snapshots = api.get(InputSnapshotsRepository);
    for (const id of [visual.generation.operation_id, start.operation_id]) {
      const operation = await operations.getById(visual.brand, id);
      if (!operation) throw new Error('Expected an AI operation');
      const snapshot = await snapshots.getById(visual.brand, operation.snapshotId);
      expect(snapshot?.dependsOn).toContainEqual({
        record_type: 'source_revision',
        record_id: photo.revisionId,
        revision: 1,
      });
      expect(JSON.stringify(snapshot)).not.toContain(photo.s3Key);
    }
    expect(await visual.design()).toEqual(original);
    layer.props.mask_asset_id = mask_asset_id;
    expect((await visual.save(1, original.document)).status).toBe(200);
    const resolved = (await render()).find(({ assetId }) => assetId === mask_asset_id);
    expect(resolved?.s3Key).toMatch(`generated/${visual.brand}/cutouts/`);
    expect(resolved?.mimeType).toBe('image/png');
    expect(JSON.stringify(done)).not.toContain(photo.s3Key);
    expect(JSON.stringify(done)).not.toContain('s3_key');
    expect(await visual.readAi()).toMatchObject({ stale: true, result: null });
  });

  it('rejects a non-photo layer and a photo whose usage has been revoked', async () => {
    const visual = await designAiPost(true);
    const original = await visual.design();
    const layer = original.document.layers.find(({ role }) => role === 'cutout');
    const headline = original.document.layers.find(({ role }) => role === 'headline');
    if (!visual.photo || !layer || !headline) throw new Error('Expected a photo and headline');
    const remove = '/design/ai/remove-background';
    const input = { draft_revision: 1, layer_id: layer.id };
    expect(
      await contractBody(
        await visual.request(remove, postJson({ ...input, layer_id: headline.id })),
        400,
        'api-error',
      ),
    ).toMatchObject({ error: { code: 'REMOVE_BACKGROUND_TARGET_INVALID' } });
    const run = await visual.startAi('remove-background', input, false);
    await db
      .update(sourceUsageDecisions)
      .set({ decision: 'do_not_use' })
      .where(eq(sourceUsageDecisions.fileId, visual.photo.fileId));
    await processor.run({ brandId: visual.brand, operationId: run.operation_id });
    expect(await visual.finishAi()).toMatchObject({ state: 'failed', stale: true, result: null });
    expect(
      await contractBody(await visual.request(remove, postJson(input)), 400, 'api-error'),
    ).toMatchObject({ error: { code: 'REMOVE_BACKGROUND_TARGET_INVALID' } });
  });
  it('routes each kind of comment and drops a patch on a locked layer', async () => {
    const visual = await designAiPost();
    const original = await visual.design();
    const headline = original.document.layers.find(({ role }) => role === 'headline');
    if (!headline) throw new Error('Missing mock headline');
    expect(await visual.readAi()).toBeNull();
    for (const target of ['parameter', 'text_field', 'background', 'caption', 'ambiguous']) {
      const request = await visual.startAi('comment', {
        draft_revision: 1,
        comment: `mock:${target}`,
      });
      expect(await visual.finishAi()).toMatchObject({
        operation_id: request.operation_id,
        kind: 'comment',
        state: 'succeeded',
        stale: false,
        result: {
          routing: {
            target,
            ...(target === 'ambiguous'
              ? { clarifying_question: expect.any(String) as unknown }
              : {}),
          },
          patch: target === 'parameter' ? { layer_id: headline.id, set: { font_size: 64 } } : null,
          warnings: [],
        },
      });
    }
    expect(await visual.design()).toEqual(original);
    headline.locked = true;
    expect((await visual.save(1, original.document)).status).toBe(200);
    await visual.startAi('comment', { draft_revision: 2, comment: 'Make the headline larger.' });
    expect(await visual.finishAi()).toMatchObject({
      state: 'succeeded',
      result: { patch: null, warnings: [expect.any(String)] },
    });
  });

  it('registers background options that can be saved through the draft endpoint', async () => {
    const visual = await designAiPost();
    // A second draft revision, so the pin differs from the document's own version.
    expect((await visual.save(1, (await visual.design()).document)).status).toBe(200);
    const original = await visual.design();
    const request = await visual.startAi('background', {
      draft_revision: 2,
      instruction: 'Use a gym as the background.',
    });
    const done = await visual.finishAi();
    expect(done).toMatchObject({ kind: 'background', state: 'succeeded', stale: false });
    const { asset_ids } = z.object({ asset_ids: z.array(z.string()).min(1) }).parse(done?.result);
    const registered = await db
      .select()
      .from(generatedAssets)
      .where(eq(generatedAssets.operationId, request.operation_id));
    expect(registered.map(({ assetId }) => assetId)).toEqual(asset_ids);
    expect(registered[0]?.s3Key).toContain(`generated/${visual.brand}/`);
    expect(await visual.design()).toEqual(original);
    const [background, ...overlays] = original.document.layers;
    const withBackground = {
      ...original.document,
      layers: [
        {
          ...background,
          type: 'image',
          props: { asset_id: asset_ids[0], fit: 'cover', opacity: 1 },
        },
        ...overlays,
      ],
    };
    expect((await visual.save(2, withBackground)).status).toBe(200);
    expect(await visual.design()).toMatchObject({ draft_revision: 3, document: withBackground });
  });

  it('returns rewrite options and recognizes matching text in final approval', async () => {
    const visual = await designAiPost();
    const original = await visual.design();
    const headline = original.document.layers.find(({ role }) => role === 'headline');
    if (!headline) throw new Error('Missing mock headline');
    await visual.startAi('rewrite', {
      draft_revision: 1,
      layer_id: headline.id,
      comment: 'Make this more inviting.',
    });
    const done = await visual.finishAi();
    expect(done).toMatchObject({
      state: 'succeeded',
      stale: false,
      result: { layer_id: headline.id },
    });
    const { options } = z
      .object({ options: z.array(z.object({ text: z.string(), why: z.string() })).length(3) })
      .parse(done?.result);
    expect(await visual.design()).toEqual(original);
    headline.props.text = options[0]?.text;
    delete headline.props.lines;
    original.document.layers.push({ ...headline, id: 'other-text' });
    expect((await visual.save(1, original.document)).status).toBe(200);
    expect(
      (await visual.request('/design/versions', postJson({ expected_revision: 2 }))).status,
    ).toBe(201);
    expect(
      await contractBody(await visual.request('/final-approval'), 200, 'api-final-approval'),
    ).toMatchObject({
      candidate: { changed_text: [{ layer_id: 'other-text', text: options[0]?.text }] },
    });
    expect(await visual.readAi()).toMatchObject({ stale: true });
  });

  it('detects stale results and rejects conflicting, unapproved and cross-brand requests', async () => {
    const visual = await designAiPost();
    const foreign = await createBrand();
    const path = `/posts/${visual.postId}/design/ai`;
    const input = { draft_revision: 1, comment: 'mock:slow' };
    expect((await requestBrand(foreign, `${path}/latest`)).status).toBe(404);
    expect((await requestBrand(foreign, `${path}/comment`, postJson(input))).status).toBe(404);
    expect(
      await contractBody(
        await visual.request('/design/ai/comment', postJson({ ...input, draft_revision: 2 })),
        409,
        'api-error',
      ),
    ).toMatchObject({ error: { code: 'REVISION_CONFLICT' } });
    await visual.startAi('comment', input);
    await poll(visual.readAi, (run) => run?.stage === 'checking', 5000, 30);
    expect(
      await contractBody(
        await visual.request(
          '/design/ai/background',
          postJson({ draft_revision: 1, instruction: 'New background' }),
        ),
        409,
        'api-error',
      ),
    ).toMatchObject({ error: { code: 'DESIGN_IN_PROGRESS' } });
    expect((await visual.saveCaption(2, 'The caption has now changed.')).status).toBe(200);
    expect(await visual.readAi()).toMatchObject({ stale: true, draft_revision: 1 });
    expect(await visual.finishAi()).toMatchObject({
      state: 'succeeded',
      stale: true,
      result: { routing: { target: 'parameter' } },
    });
    expect(
      await contractBody(
        await visual.request('/design/ai/comment', postJson(input)),
        409,
        'api-error',
      ),
    ).toMatchObject({ error: { code: 'CAPTION_NOT_APPROVED' } });
  });

  it('cancels the latest edit idempotently', async () => {
    const visual = await designAiPost();
    await visual.startAi('comment', { draft_revision: 1, comment: 'mock:slow' });
    for (let i = 0; i < 2; i++) {
      const response = await visual.request('/design/ai/latest/cancel', { method: 'POST' });
      expect(await contractBody(response, 200, 'api-design-ai-run')).toMatchObject({
        run: { state: 'cancelled', result: null },
      });
    }
    expect((await visual.read()).state).toBe('succeeded');
  });

  it('settles an edit racing its cancellation without a deadlock (D-45 lock order)', async () => {
    const visual = await designAiPost();
    for (let attempt = 0; attempt < 6; attempt++) {
      await visual.startAi('comment', { draft_revision: 1, comment: 'Make the headline larger.' });
      const job = jobs.at(-1);
      // Spread the cancellations across the result's acceptance window.
      await sleep(attempt * 8);
      const response = await visual.request('/design/ai/latest/cancel', { method: 'POST' });
      await job;
      const run = await visual.finishAi();
      if (response.status === 200) expect(run?.state).toBe('cancelled');
      else {
        expect(await contractBody(response, 409, 'api-error')).toMatchObject({
          error: { code: 'OPERATION_FINISHED' },
        });
        expect(run?.state).toBe('succeeded');
      }
    }
  });
});
