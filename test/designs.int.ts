import { createHash, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { crc32, deflateSync } from 'node:zlib';
import type { DesignDocument } from '@elcode-org/contracts';
import type { INestApplication } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import type { Express } from 'express';
import request from 'supertest';
import { z } from 'zod';
import { DesignRenderProcessor } from '../src/ai-integration/worker/design-render.processor.js';
import { DesignRenderQueue } from '../src/ai-integration/worker/design-render.queue.js';
import { createHttpApp } from '../src/bootstrap.js';
import { parseConfig } from '../src/config/config.js';
import { CaptionsRepository } from '../src/content/captions.repository.js';
import { BrandsRepository } from '../src/db/brands.repository.js';
import { databaseErrorCode } from '../src/db/database-error.js';
import { DATABASE } from '../src/db/db.js';
import type { Db } from '../src/db/db.js';
import { designRenders } from '../src/db/schema/designs.js';
import { sourceUsageDecisions } from '../src/db/schema/source-usage.js';
import { sourceFiles, sourceRevisions } from '../src/db/schema/sources.js';
import { strategyPackageVersions } from '../src/db/schema/strategy.js';
import { MAX_DESIGN_DOCUMENT_BYTES } from '../src/designs/design-document.rules.js';
import { SourceFileDesignAssetResolver } from '../src/designs/design-asset-resolver.js';
import { DesignRendersRepository } from '../src/designs/design-renders.repository.js';
import { DesignsService } from '../src/designs/designs.service.js';
import { SourceStorageProvider } from '../src/sources/source-storage.provider.js';
import { designBackground, designDocument, designText } from './design-fixtures.js';
import { poll } from './e2e/harness.js';
import { captureContractResponses } from './openapi-http.js';

const postResponse = z.object({ id: z.uuid(), state: z.string() });
const versionResponse = z.object({ number: z.number(), created_at: z.string() });
const { jest } = import.meta;

function blankPng(width: number, height: number) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  const chunk = (type: string, data: Buffer) => {
    const payload = Buffer.concat([Buffer.from(type), data]);
    const bytes = Buffer.alloc(data.length + 12);
    bytes.writeUInt32BE(data.length);
    payload.copy(bytes, 4);
    bytes.writeUInt32BE(crc32(payload), bytes.length - 4);
    return bytes;
  };
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.alloc((width + 1) * height))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function expectError(code: string) {
  return ({ body }: { body: unknown }) => {
    expect(body).toMatchObject({ error: { code } });
  };
}

describe('design drafts and versions against the real database', () => {
  let app: INestApplication<Server>;
  let db: Db;
  let designs: DesignsService;
  let captions: CaptionsRepository;
  let validateResponses: () => void;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    app = await createHttpApp(parseConfig(process.env), { write: () => undefined });
    validateResponses = captureContractResponses(app.getHttpAdapter().getInstance() as Express);
    await app.init();
    db = app.get<Db>(DATABASE);
    designs = app.get(DesignsService);
    captions = app.get(CaptionsRepository);
  });

  afterAll(async () => {
    await app.close();
    validateResponses();
  });

  async function createBrand() {
    const brand = await app
      .get(BrandsRepository)
      .create({ name: 'Designs brand', slug: `designs-${randomUUID()}` });
    return brand.id;
  }

  async function createAsset(brandId: string, kind: 'photo' | 'font') {
    const id = randomUUID();
    await db.insert(sourceFiles).values({ id, brandId, name: kind, kind });
    return `asset_${id}`;
  }

  async function setup() {
    const brandId = await createBrand();
    await db.insert(strategyPackageVersions).values({
      brandId,
      number: 1,
      content: { schema_version: 3, sections: [], gaps: [], facts: [], assets: [] },
    });
    const brandPosts = `/brands/${brandId}/posts`;
    const { id: postId } = postResponse.parse(
      (
        await http()
          .post(brandPosts)
          .send({ name: 'Spring trial week', package_version: 1 })
          .expect(201)
      ).body,
    );
    const post = `${brandPosts}/${postId}`;
    const path = `${post}/design`;
    await http()
      .put(`${post}/caption`)
      .send({ expected_revision: 0, text: 'Trial week' })
      .expect(200);
    const captionRevisionId = await approve(brandId, postId, post, 1);
    const photo = await createAsset(brandId, 'photo');
    const document = designDocument(postId, [designBackground(photo), designText()]);
    const create = () => designs.createFromProposal(brandId, postId, captionRevisionId, document);
    return { brandId, postId, post, path, captionRevisionId, document, photo, create };
  }

  async function approve(brandId: string, postId: string, path: string, revision: number) {
    await http().post(`${path}/caption/approve`).send({ expected_revision: revision }).expect(200);
    const caption = await captions.currentCaption(brandId, postId);
    if (!caption?.approved) throw new Error('Expected an approved caption');
    return caption.id;
  }

  it('creates, saves, freezes and restores without mutating version history', async () => {
    const { path, post, captionRevisionId, document, create } = await setup();
    await http().get(path).expect(404);
    const first = await create();
    expect(first).toEqual({
      draft_revision: 1,
      document,
      caption_revision_id: captionRevisionId,
      caption_changed: false,
      versions: [],
    });
    await http().get(path).expect(200, first);
    expect(postResponse.parse((await http().get(post).expect(200)).body).state).toBe(
      'design_editing',
    );

    const edited = { ...document, tokens_ref: 'edit_one' };
    const saved = await http()
      .put(`${path}/draft`)
      .send({ expected_revision: 1, document: edited })
      .expect(200);
    expect(saved.body).toEqual({ ...first, draft_revision: 2, document: edited });

    const frozen = await http().post(`${path}/versions`).send({ expected_revision: 2 }).expect(201);
    const { created_at } = versionResponse.parse(frozen.body);
    expect(frozen.body).toEqual({
      number: 1,
      document: edited,
      caption_revision_id: captionRevisionId,
      created_at,
      render: { state: 'queued', failure: null },
    });

    const newest = { ...document, tokens_ref: 'edit_two' };
    await http().put(`${path}/draft`).send({ expected_revision: 2, document: newest }).expect(200);
    await http()
      .put(`${path}/draft`)
      .send({ expected_revision: 2, document })
      .expect(409)
      .expect(expectError('REVISION_CONFLICT'));
    await http()
      .post(`${path}/versions`)
      .send({ expected_revision: 2 })
      .expect(409)
      .expect(expectError('REVISION_CONFLICT'));
    await http()
      .post(`${path}/versions/1/restore`)
      .send({ expected_revision: 2 })
      .expect(409)
      .expect(expectError('REVISION_CONFLICT'));
    await http().get(`${path}/versions/2`).expect(404);
    await http().get(`${path}/versions/4294967297`).expect(404);
    await http()
      .get(`${path}/versions/1`)
      .expect(200, frozen.body as object);

    const second = await http().post(`${path}/versions`).send({ expected_revision: 3 }).expect(201);
    expect(second.body).toMatchObject({ number: 2, document: newest });
    const restored = await http()
      .post(`${path}/versions/1/restore`)
      .send({ expected_revision: 3 })
      .expect(200);
    expect(restored.body).toEqual({
      ...first,
      draft_revision: 4,
      document: edited,
      versions: [
        {
          number: 2,
          caption_revision_id: captionRevisionId,
          created_at: versionResponse.parse(second.body).created_at,
          render: { state: 'queued', failure: null },
        },
        {
          number: 1,
          caption_revision_id: captionRevisionId,
          created_at,
          render: { state: 'queued', failure: null },
        },
      ],
    });
    await http()
      .get(path)
      .expect(200, restored.body as object);
    await http()
      .get(`${path}/versions/1`)
      .expect(200, frozen.body as object);
  });

  it('fences concurrent draft writes and allocates unique consecutive version numbers', async () => {
    const { path, document, create } = await setup();
    await create();
    const writes = await Promise.all(
      ['first', 'second'].map((tokens_ref) =>
        http()
          .put(`${path}/draft`)
          .send({ expected_revision: 1, document: { ...document, tokens_ref } }),
      ),
    );
    expect(writes.map(({ status }) => status).sort()).toEqual([200, 409]);
    const versions = await Promise.all(
      [1, 2].map(() => http().post(`${path}/versions`).send({ expected_revision: 2 }).expect(201)),
    );
    expect(versions.map(({ body }) => versionResponse.parse(body).number).sort()).toEqual([1, 2]);
  });

  it('enforces append-only versions in PostgreSQL', async () => {
    const { path, postId, create } = await setup();
    await create();
    await http().post(`${path}/versions`).send({ expected_revision: 1 }).expect(201);
    for (const statement of [
      sql`update design_versions set number = 2 where post_id = ${postId}`,
      sql`delete from design_versions where post_id = ${postId}`,
      sql`truncate design_versions, design_renders`,
    ]) {
      await expect(db.execute(statement).catch(databaseErrorCode)).resolves.toBe('55000');
    }
    await http().get(`${path}/versions/1`).expect(200);
  });

  it('recovers a lost enqueue, rechecks consent, then exports the retried version', async () => {
    const { path, brandId, postId, photo, create } = await setup();
    const fileId = photo.slice('asset_'.length);
    const s3Key = `brands/${brandId}/files/${fileId}/render-source.png`;
    await db.insert(sourceRevisions).values({
      brandId,
      fileId,
      revision: 1,
      originalFilename: 'photo.png',
      mimeType: 'image/png',
      sizeBytes: 100,
      sha256: '0'.repeat(64),
      uploadKey: `${s3Key}.upload`,
      s3Key,
      processingState: 'stored',
    });
    await db.update(sourceFiles).set({ currentRevision: 1 }).where(eq(sourceFiles.id, fileId));
    await db.insert(sourceUsageDecisions).values({
      brandId,
      fileId,
      sourceRevision: 1,
      revision: 1,
      decision: 'use_in_posts',
      rightsConfirmed: true,
      peoplePresent: false,
    });
    const usage = (decision: 'do_not_use' | 'use_in_posts') =>
      db
        .update(sourceUsageDecisions)
        .set({ decision })
        .where(eq(sourceUsageDecisions.fileId, fileId));

    await create();
    const version = `${path}/versions/1`;
    await http().post(`${path}/versions`).send({ expected_revision: 1 }).expect(201);
    await http()
      .post(`${version}/render`)
      .expect(409)
      .expect(expectError('DESIGN_RENDER_NOT_FAILED'));
    await usage('do_not_use');
    const renders = app.get(DesignRendersRepository);
    const read = async () => {
      const [row] = await db.select().from(designRenders).where(eq(designRenders.postId, postId));
      if (!row) throw new Error('Expected a render row');
      return row;
    };
    const queued = await read();
    // Reserve without sending to Redis, like a process exiting between the two operations.
    expect(await renders.reserveDispatch()).toEqual(
      expect.arrayContaining([expect.objectContaining({ versionId: queued.versionId })]),
    );
    await db
      .update(designRenders)
      .set({ dispatchAt: new Date(0) })
      .where(eq(designRenders.versionId, queued.versionId));

    const bytes = blankPng(1080, 1350);
    const renderer = { render: jest.fn(() => Promise.resolve(bytes)) };
    const config = parseConfig({ ...process.env, RENDER_WEB_URL: 'http://render.example.test' });
    const storage = app.get(SourceStorageProvider);
    const processor = new DesignRenderProcessor(
      config,
      renders,
      app.get(SourceFileDesignAssetResolver),
      renderer,
      storage,
    );
    const queue = new DesignRenderQueue(config, renders, processor, { error: () => undefined });
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const pngKey = `renders/${brandId}/${postId}/1-${sha256}.png`;
    queue.start();
    try {
      const failed = await poll(read, (row) => row.state === 'failed', 7_000);
      expect(failed.attempts).toBe(3);
      const failure = 'A design asset is unavailable or no longer eligible for posts.';
      await http()
        .get(version)
        .expect(200)
        .expect(({ body }) => {
          expect(body).toMatchObject({ render: { state: 'failed', failure } });
        });
      await usage('use_in_posts');
      await http().post(`${version}/render`).expect(202, { state: 'queued', failure: null });
      const succeeded = await poll(read, (row) => row.state === 'succeeded', 7_000);
      expect(succeeded).toMatchObject({
        attempts: 1,
        failure: null,
        width: 1080,
        height: 1350,
        sha256,
        s3Key: pngKey,
      });
      expect(renderer.render).toHaveBeenCalledWith(
        expect.objectContaining({ post_id: postId }),
        [expect.objectContaining({ assetId: photo, s3Key })],
        expect.any(AbortSignal),
      );
      await expect(storage.readUpload(pngKey)).resolves.toEqual({ bytes });
      const signedRender = {
        state: 'succeeded',
        failure: null,
        download_url: expect.any(String) as unknown,
      };
      await http()
        .get(version)
        .expect(200)
        .expect(({ body }) => {
          expect(body).toMatchObject({ render: signedRender });
        });
      await http()
        .get(path)
        .expect(200)
        .expect(({ body }) => {
          expect(body).toMatchObject({ versions: [{ number: 1, render: signedRender }] });
        });
      await http()
        .post(`${version}/render`)
        .expect(409)
        .expect(expectError('DESIGN_RENDER_NOT_FAILED'));
    } finally {
      await queue.close();
      await storage.remove(pngKey);
    }
  }, 20_000);

  it('rejects cross-brand posts on every route and at proposal creation', async () => {
    const { path, postId, captionRevisionId, document, create } = await setup();
    await create();
    await http().post(`${path}/versions`).send({ expected_revision: 1 }).expect(201);
    const otherBrand = await createBrand();
    const otherPath = `/brands/${otherBrand}/posts/${postId}/design`;
    await http().get(otherPath).expect(404);
    await http().put(`${otherPath}/draft`).send({ expected_revision: 1, document }).expect(404);
    await http().post(`${otherPath}/versions`).send({ expected_revision: 1 }).expect(404);
    await http().get(`${otherPath}/versions/1`).expect(404);
    await http().post(`${otherPath}/versions/1/render`).expect(404);
    await http().post(`${otherPath}/versions/1/restore`).send({ expected_revision: 1 }).expect(404);
    await expect(
      designs.createFromProposal(otherBrand, postId, captionRevisionId, document),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('checks the brand of images, masks and fonts, including proposal file assets', async () => {
    const { brandId, postId, path, captionRevisionId, photo, create } = await setup();
    const otherBrand = await createBrand();
    const foreignPhoto = await createAsset(otherBrand, 'photo');
    const foreignFont = await createAsset(otherBrand, 'font');
    const background = designBackground(photo);
    const headline = designText();
    await create();
    const invalidAssetLayers: DesignDocument['layers'][] = [
      [designBackground(foreignPhoto)],
      [{ ...background, props: { ...background.props, mask_asset_id: foreignPhoto } }],
      [background, { ...headline, props: { ...headline.props, font_asset_id: foreignFont } }],
    ];
    for (const layers of invalidAssetLayers) {
      await http()
        .put(`${path}/draft`)
        .send({ expected_revision: 1, document: designDocument(postId, layers) })
        .expect(400)
        .expect(expectError('INVALID_DESIGN_ASSET'));
    }
    const foreignDocument = designDocument(postId, [designBackground(foreignPhoto)]);
    await expect(
      designs.createFromProposal(brandId, postId, captionRevisionId, foreignDocument),
    ).rejects.toMatchObject({ code: 'INVALID_DESIGN_ASSET' });
  });

  it('rejects an unregistered generated asset', async () => {
    const { brandId, postId, captionRevisionId } = await setup();
    const generated = 'asset_gen_18f3caa04771bcfbde2b';
    const document = designDocument(postId, [designBackground(generated)]);
    await expect(
      designs.createFromProposal(brandId, postId, captionRevisionId, document),
    ).rejects.toMatchObject({ code: 'INVALID_DESIGN_ASSET' });
  });

  it('reports caption changes and preserves each version’s caption when restoring', async () => {
    const { brandId, postId, post, path, captionRevisionId, document, create } = await setup();
    await create();
    await http().post(`${path}/versions`).send({ expected_revision: 1 }).expect(201);
    await http()
      .put(`${post}/caption`)
      .send({ expected_revision: 2, text: 'A new trial week' })
      .expect(200);
    await http()
      .get(path)
      .expect(200)
      .expect(({ body }) => {
        expect(body).toMatchObject({ caption_changed: true });
      });
    await http()
      .put(`${path}/draft`)
      .send({ expected_revision: 1, document })
      .expect(409)
      .expect(expectError('DESIGN_NOT_EDITABLE'));
    await expect(create()).rejects.toMatchObject({ code: 'CAPTION_CHANGED' });

    const approved = await approve(brandId, postId, post, 3);
    await http()
      .get(path)
      .expect(200)
      .expect(({ body }) => {
        expect(body).toMatchObject({
          caption_revision_id: captionRevisionId,
          caption_changed: true,
        });
      });
    await expect(create()).rejects.toMatchObject({ code: 'CAPTION_CHANGED' });
    const replacement = await designs.createFromProposal(brandId, postId, approved, {
      ...document,
      tokens_ref: 'new_caption',
    });
    expect(replacement).toMatchObject({
      draft_revision: 2,
      caption_revision_id: approved,
      caption_changed: false,
    });
    expect(replacement.versions.map(({ number }) => number)).toEqual([1]);

    await http()
      .post(`${path}/versions/1/restore`)
      .send({ expected_revision: 2 })
      .expect(200)
      .expect(({ body }) => {
        expect(body).toMatchObject({
          draft_revision: 3,
          document,
          caption_revision_id: captionRevisionId,
          caption_changed: true,
        });
      });
  });

  it('accepts a 512 KB document through the draft HTTP envelope and rejects a larger document', async () => {
    const { path, document, create } = await setup();
    await create();
    const padding =
      MAX_DESIGN_DOCUMENT_BYTES -
      Buffer.byteLength(JSON.stringify({ ...document, tokens_ref: '' }));
    const atLimit = { ...document, tokens_ref: 'a'.repeat(padding) };
    await http().put(`${path}/draft`).send({ expected_revision: 1, document: atLimit }).expect(200);
    await http()
      .put(`${path}/draft`)
      .send({
        expected_revision: 2,
        document: { ...atLimit, tokens_ref: atLimit.tokens_ref + 'a' },
      })
      .expect(400)
      .expect(expectError('INVALID_DESIGN_DOCUMENT'));
  });
});
