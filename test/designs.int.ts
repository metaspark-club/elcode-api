import { createHash, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { crc32, deflateSync } from 'node:zlib';
import { fixtures, isOperationOutput } from '@elcode-org/contracts';
import { toJson } from '../src/ai-integration/input-hash.js';
import type { DesignDocument } from '@elcode-org/contracts';
import type { INestApplication } from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';
import type { Express } from 'express';
import request from 'supertest';
import { z } from 'zod';
import { DesignRenderProcessor } from '../src/ai-integration/worker/design-render.processor.js';
import { DesignRenderQueue } from '../src/ai-integration/worker/design-render.queue.js';
import type { Json } from '../src/ai-integration/input-hash.js';
import type { OperationType } from '../src/ai-integration/operation-types.js';
import { createHttpApp } from '../src/bootstrap.js';
import { parseConfig } from '../src/config/config.js';
import { CaptionsRepository } from '../src/content/captions.repository.js';
import { BrandsRepository } from '../src/db/brands.repository.js';
import { databaseErrorCode } from '../src/db/database-error.js';
import { DATABASE } from '../src/db/db.js';
import type { Db } from '../src/db/db.js';
import { aiOperations, aiProposals, inputSnapshots } from '../src/db/schema/ai-integration.js';
import { postCaptionRuns } from '../src/db/schema/captions.js';
import {
  designRenders,
  designs as designDrafts,
  designVersions,
  generatedAssets,
  postDesignRuns,
  postFinalApprovals,
} from '../src/db/schema/designs.js';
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
import { insertFact } from './fact-fixtures.js';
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

  async function setup(options: { brandId?: string; name?: string } = {}) {
    const brandId = options.brandId ?? (await createBrand());
    if (!options.brandId) {
      await db.insert(strategyPackageVersions).values({
        brandId,
        number: 1,
        content: { schema_version: 3, sections: [], gaps: [], facts: [], assets: [] },
      });
    }
    const brandPosts = `/brands/${brandId}/posts`;
    const { id: postId } = postResponse.parse(
      (
        await http()
          .post(brandPosts)
          .send({ name: options.name ?? 'Spring trial week', package_version: 1 })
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

  async function makePhotoEligible(brandId: string, photo: string) {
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
    return { fileId, s3Key };
  }

  /** A valid caption result whose first candidate (`A1`) has `caption` and states no facts. */
  function captionProposal(caption: string): Json {
    const output: unknown = structuredClone(
      fixtures['content-generate-captions-output']?.valid['happy-path'],
    );
    if (!isOperationOutput('content.generate_captions', output) || !('candidates' in output))
      throw new Error('Missing caption proposals fixture');
    const [first] = output.candidates;
    Object.assign(first, { caption, claims_used: [] });
    for (const audit of output.audits) if (audit.candidate === first.angle_id) audit.claims = [];
    return toJson(output);
  }

  async function recordProposal(
    brandId: string,
    type: OperationType,
    output: Json,
    state: 'applied' | 'available',
  ) {
    const [snapshot] = await db
      .insert(inputSnapshots)
      .values({
        brandId,
        input: {},
        dependsOn: [],
        inputHash: 'test',
      })
      .returning();
    if (!snapshot) throw new Error('Missing input snapshot');
    const [operation] = await db
      .insert(aiOperations)
      .values({
        brandId,
        type,
        requestId: randomUUID(),
        snapshotId: snapshot.id,
        inputHash: snapshot.inputHash,
        deadlineAt: new Date(),
        finishedAt: new Date(),
        state: 'succeeded',
      })
      .returning();
    if (!operation) throw new Error('Missing operation');
    await db.insert(aiProposals).values({
      brandId,
      operationId: operation.id,
      output,
      state,
      provenance: { promptVersion: null, modelVersion: null, pipelineVersion: 'test' },
    });
    return operation.id;
  }

  async function markRendered(postId: string, number = 1) {
    const s3Key = `test/final-approval/${postId}/${String(number)}.png`;
    const version = db
      .select({ id: designVersions.id })
      .from(designVersions)
      .where(and(eq(designVersions.postId, postId), eq(designVersions.number, number)));
    await db
      .update(designRenders)
      .set({
        state: 'succeeded',
        s3Key,
        width: 1080,
        height: 1350,
        sha256: '0'.repeat(64),
      })
      .where(eq(designRenders.versionId, version));
    return s3Key;
  }

  const approvalInput = (captionRevisionId: string) => ({
    version_number: 1,
    caption_revision_id: captionRevisionId,
    caption_checked: true,
    design_checked: true,
    acknowledged_layer_ids: ['headline'],
    tags: ['spring', 'Announcements'],
  });

  describe('final approval', () => {
    it.each([
      'NO_VERSION',
      'UNSAVED_DESIGN_CHANGES',
      'CAPTION_NOT_APPROVED',
      'CAPTION_CHANGED',
      'RENDER_NOT_READY',
      'INELIGIBLE_SOURCE',
    ])('reports and rejects %s', async (code) => {
      const { brandId, postId, post, path, captionRevisionId, document, photo, create } =
        await setup();
      const base = `${post}/final-approval`;
      const { fileId } = await makePhotoEligible(brandId, photo);
      await create();
      if (code !== 'NO_VERSION')
        await http().post(`${path}/versions`).send({ expected_revision: 1 }).expect(201);
      if (code !== 'NO_VERSION' && code !== 'RENDER_NOT_READY') await markRendered(postId);
      if (code === 'UNSAVED_DESIGN_CHANGES')
        await http()
          .put(`${path}/draft`)
          .send({ expected_revision: 1, document: { ...document, tokens_ref: 'edited' } })
          .expect(200);
      if (code === 'CAPTION_NOT_APPROVED' || code === 'CAPTION_CHANGED')
        await http()
          .put(`${post}/caption`)
          .send({ expected_revision: 2, text: 'A new caption' })
          .expect(200);
      if (code === 'CAPTION_CHANGED') await approve(brandId, postId, post, 3);
      if (code === 'INELIGIBLE_SOURCE')
        await db
          .update(sourceUsageDecisions)
          .set({ decision: 'do_not_use' })
          .where(eq(sourceUsageDecisions.fileId, fileId));

      await http()
        .get(base)
        .expect(200)
        .expect(({ body }) => {
          expect(body).toMatchObject({
            status: 'none',
            approval: null,
            blockers: [{ code, message: expect.any(String) as unknown }],
          });
          if (code === 'NO_VERSION') expect(body).toHaveProperty('candidate', null);
        });
      await http()
        .post(base)
        .send(approvalInput(captionRevisionId))
        .expect(409)
        .expect(expectError(code));
      await http()
        .get(`${base}/download`)
        .expect(409)
        .expect(expectError('FINAL_APPROVAL_REQUIRED'));
    });

    it('rechecks caption facts after both the caption approval and the PNG export', async () => {
      const { brandId, postId, post, path, document, photo } = await setup();
      const fact = await insertFact(db, {
        brandId,
        statement: 'Certified coaches.',
        type: 'credential',
        status: 'confirmed',
        publicUse: 'yes',
      });
      await db.transaction((tx) =>
        captions.append(
          brandId,
          postId,
          2,
          {
            text: fact.statement,
            factIds: [fact.id],
            approved: false,
            briefRevision: 1,
          },
          tx,
        ),
      );
      const captionId = await approve(brandId, postId, post, 3);
      await makePhotoEligible(brandId, photo);
      await designs.createFromProposal(brandId, postId, captionId, document);
      await http().post(`${path}/versions`).send({ expected_revision: 1 }).expect(201);
      await markRendered(postId);
      const base = `${post}/final-approval`;
      await http()
        .get(base)
        .expect(200)
        .expect(({ body }) => {
          expect(body).toHaveProperty('blockers', []);
        });
      await http()
        .post(`/brands/${brandId}/facts/${fact.id}/retire`)
        .send({ expected_revision: 1 })
        .expect(200);
      await http()
        .post(base)
        .send(approvalInput(captionId))
        .expect(409)
        .expect(expectError('INELIGIBLE_SOURCE'));
    });

    it('checks the exact revision, both confirmations, changed text and tag limits', async () => {
      const { brandId, postId, post, path, captionRevisionId, document, photo, create } =
        await setup();
      await makePhotoEligible(brandId, photo);
      await create();
      const operationId = await recordProposal(
        brandId,
        'content.generate_visual_draft',
        JSON.parse(JSON.stringify({ design_document: document })) as Json,
        'applied',
      );
      await db.insert(postDesignRuns).values({ brandId, postId, operationId, captionRevisionId });
      const extra = { ...designText(), id: 'extra' };
      await http()
        .put(`${path}/draft`)
        .send({
          expected_revision: 1,
          document: { ...document, layers: [...document.layers, extra] },
        })
        .expect(200);
      await http().post(`${path}/versions`).send({ expected_revision: 2 }).expect(201);
      await markRendered(postId);
      const base = `${post}/final-approval`;
      const input = approvalInput(captionRevisionId);
      await http()
        .get(base)
        .expect(200)
        .expect(({ body }) => {
          expect(body).toMatchObject({
            status: 'none',
            approval: null,
            blockers: [],
            candidate: {
              caption: { revision_id: captionRevisionId, text: 'Trial week' },
              changed_text: [{ layer_id: 'extra', text: extra.props.text }],
            },
          });
        });
      for (const change of [{ version_number: 2 }, { caption_revision_id: randomUUID() }])
        await http()
          .post(base)
          .send({ ...input, ...change })
          .expect(409)
          .expect(expectError('REVISION_CONFLICT'));
      for (const change of [
        { caption_checked: false },
        { design_checked: false },
        { tags: [''] },
        { tags: ['a'.repeat(41)] },
        { tags: Array<string>(11).fill('tag') },
      ])
        await http()
          .post(base)
          .send({ ...input, ...change })
          .expect(400)
          .expect(expectError('BAD_REQUEST'));
      await http().post(base).send(input).expect(400).expect(expectError('UNACKNOWLEDGED_LAYER'));
      const tags = ['🎉'.repeat(40), ...input.tags];
      await http()
        .post(base)
        .send({ ...input, tags, acknowledged_layer_ids: ['extra'] })
        .expect(200)
        .expect(({ body }) => {
          expect(body).toMatchObject({ status: 'approved', approval: { tags } });
        });
    });

    it('pins the approved version, signs the attachment and cancels approval on a design save', async () => {
      const { brandId, postId, post, path, captionRevisionId, document, photo, create } =
        await setup();
      await makePhotoEligible(brandId, photo);
      await create();
      await http().post(`${path}/versions`).send({ expected_revision: 1 }).expect(201);
      const key = await markRendered(postId);
      const base = `${post}/final-approval`;
      const input = approvalInput(captionRevisionId);
      const png = blankPng(1080, 1350);
      const storage = app.get(SourceStorageProvider);
      await storage.store(key, png, 'image/png');
      try {
        const approved = await http().post(base).send(input).expect(200);
        expect(approved.body).toMatchObject({
          status: 'approved',
          blockers: [],
          approval: {
            version_number: 1,
            caption_revision_id: captionRevisionId,
            tags: input.tags,
            approved_at: expect.any(String) as unknown,
          },
        });
        await http()
          .get(post)
          .expect(200)
          .expect(({ body }) => {
            expect(body).toHaveProperty('state', 'approved');
          });
        await http().post(base).send(input).expect(200);
        expect(
          await db.select().from(postFinalApprovals).where(eq(postFinalApprovals.postId, postId)),
        ).toHaveLength(1);
        await http().post(`${path}/versions`).send({ expected_revision: 1 }).expect(201);
        await http()
          .get(base)
          .expect(200)
          .expect(({ body }) => {
            expect(body).toMatchObject({ status: 'approved', candidate: { version_number: 1 } });
          });
        const result = await http().get(`${base}/download`).expect(200);
        const { file_name, download_url } = z
          .object({ file_name: z.string(), download_url: z.url() })
          .parse(result.body);
        expect(file_name).toBe(`post-${postId}-v1.png`);
        const download = await fetch(download_url);
        expect(download.status).toBe(200);
        expect(download.headers.get('content-disposition')).toBe(
          `attachment; filename="${file_name}"`,
        );
        expect(Buffer.from(await download.arrayBuffer())).toEqual(png);

        await http()
          .put(`${path}/draft`)
          .send({ expected_revision: 1, document: { ...document, tokens_ref: 'edited' } })
          .expect(200);
        await http()
          .get(post)
          .expect(200)
          .expect(({ body }) => {
            expect(body).toHaveProperty('state', 'design_editing');
          });
        await http()
          .get(`${post}/captions`)
          .expect(200)
          .expect(({ body }) => {
            expect(body).toMatchObject({ caption: { approved: true } });
          });
        await http()
          .get(base)
          .expect(200)
          .expect(({ body }) => {
            expect(body).toMatchObject({
              status: 'cancelled',
              approval: { version_number: 1 },
              candidate: { version_number: 2 },
            });
          });
        await http().get(`${base}/download`).expect(409);
        await http().post(`${path}/versions/1/restore`).send({ expected_revision: 2 }).expect(200);
        await http()
          .get(base)
          .expect(200)
          .expect(({ body }) => {
            expect(body).toHaveProperty('status', 'cancelled');
          });
        await markRendered(postId, 2);
        await http()
          .post(base)
          .send({ ...input, version_number: 2 })
          .expect(200);
        expect(
          await db.select().from(postFinalApprovals).where(eq(postFinalApprovals.postId, postId)),
        ).toHaveLength(2);
        for (const statement of [
          sql`update post_final_approvals set tags = '{}' where post_id = ${postId}`,
          sql`delete from post_final_approvals where post_id = ${postId}`,
          sql`truncate post_final_approvals`,
        ])
          await expect(db.execute(statement).catch(databaseErrorCode)).resolves.toBe('55000');
      } finally {
        await storage.remove(key);
      }
    });

    it.each(['edit', 'choose'])(
      'cancels both approvals on caption %s and rebinds the next saved version',
      async (action) => {
        const { brandId, postId, post, path, captionRevisionId, photo, create } = await setup();
        await makePhotoEligible(brandId, photo);
        await create();
        await http().post(`${path}/versions`).send({ expected_revision: 1 }).expect(201);
        await markRendered(postId);
        const base = `${post}/final-approval`;
        const input = approvalInput(captionRevisionId);
        await http().post(base).send(input).expect(200);
        const otherBrand = await createBrand();
        const foreign = `/brands/${otherBrand}/posts/${postId}/final-approval`;
        await http().get(foreign).expect(404);
        await http().post(foreign).send(input).expect(404);
        await http().get(`${foreign}/download`).expect(404);

        const save = { expected_revision: 2, text: 'Pick a new trial' };
        if (action === 'choose') {
          const operationId = await recordProposal(
            brandId,
            'content.generate_captions',
            captionProposal(save.text),
            'available',
          );
          await db
            .insert(postCaptionRuns)
            .values({ brandId, postId, operationId, briefRevision: 1 });
          Object.assign(save, { candidate: { operation_id: operationId, candidate_id: 'A1' } });
        }
        await http()
          .put(`${post}/caption`)
          .send(save)
          .expect(200)
          .expect(({ body }) => {
            expect(body).toMatchObject({ post_state: 'drafting', caption: { approved: false } });
          });
        await http()
          .get(base)
          .expect(200)
          .expect(({ body }) => {
            expect(body).toMatchObject({
              status: 'cancelled',
              blockers: [{ code: 'CAPTION_NOT_APPROVED' }],
            });
          });
        const newCaption = await approve(brandId, postId, post, 3);
        await http()
          .get(base)
          .expect(200)
          .expect(({ body }) => {
            expect(body).toMatchObject({
              status: 'cancelled',
              blockers: [{ code: 'CAPTION_CHANGED' }],
            });
          });
        await http()
          .post(`${path}/versions`)
          .send({ expected_revision: 1 })
          .expect(201)
          .expect(({ body }) => {
            expect(body).toHaveProperty('caption_revision_id', newCaption);
          });
        await markRendered(postId, 2);
        await http()
          .get(base)
          .expect(200)
          .expect(({ body }) => {
            expect(body).toMatchObject({
              status: 'cancelled',
              blockers: [],
              candidate: {
                version_number: 2,
                caption: { revision_id: newCaption, text: save.text },
              },
            });
          });
        await http()
          .post(base)
          .send({ ...input, version_number: 2, caption_revision_id: newCaption })
          .expect(200);
      },
    );

    it('waits for a competing design save before checking and approving the version', async () => {
      const { brandId, postId, post, path, captionRevisionId, document, photo, create } =
        await setup();
      await makePhotoEligible(brandId, photo);
      await create();
      await http().post(`${path}/versions`).send({ expected_revision: 1 }).expect(201);
      await markRendered(postId);
      const base = `${post}/final-approval`;
      let approval: Promise<request.Response> | undefined;
      await db.transaction(async (tx) => {
        await captions.lockPost(brandId, postId, tx);
        const pid = (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)).rows[0]
          ?.pid;
        approval = http()
          .post(base)
          .send(approvalInput(captionRevisionId))
          .then((response) => response);
        await poll(
          async () => {
            const result = await db.execute<{ waiting: boolean }>(
              sql`select exists (select 1 from pg_stat_activity where ${pid} = any(pg_blocking_pids(pid))) as waiting`,
            );
            return result.rows[0]?.waiting;
          },
          (waiting) => waiting === true,
          2000,
        );
        await tx
          .update(designDrafts)
          .set({ document: { ...document, tokens_ref: 'new' }, draftRevision: 2 })
          .where(and(eq(designDrafts.brandId, brandId), eq(designDrafts.postId, postId)));
      });
      const response = await approval;
      expect(response?.status).toBe(409);
      if (!response) throw new Error('Final approval was not started');
      expectError('UNSAVED_DESIGN_CHANGES')(response);
      expect(
        await db.select().from(postFinalApprovals).where(eq(postFinalApprovals.postId, postId)),
      ).toHaveLength(0);
    });
  });

  async function approve(brandId: string, postId: string, path: string, revision: number) {
    await http().post(`${path}/caption/approve`).send({ expected_revision: revision }).expect(200);
    const caption = await captions.currentCaption(brandId, postId);
    if (!caption?.approved) throw new Error('Expected an approved caption');
    return caption.id;
  }

  describe('approved library', () => {
    const page = z.object({
      items: z.array(z.object({ post_id: z.uuid() })),
      total: z.number(),
      tags: z.array(z.string()),
      next_cursor: z.string().nullable(),
    });

    it('filters, pages and drops cancelled approvals while retaining recorded history', async () => {
      const first = await setup({ name: 'Spring 50% trial' });
      const second = await setup({ brandId: first.brandId, name: 'Campus week' });
      const third = await setup({ brandId: first.brandId, name: 'Autumn week' });
      const foreign = await setup();
      const library = `/brands/${first.brandId}/library`;
      const foreignLibrary = `/brands/${foreign.brandId}/library`;
      await http().get(library).expect(200, { items: [], total: 0, tags: [], next_cursor: null });

      async function publish(source: typeof first, tags: string[]) {
        await makePhotoEligible(source.brandId, source.photo);
        await source.create();
        await http().post(`${source.path}/versions`).send({ expected_revision: 1 }).expect(201);
        await markRendered(source.postId);
        const response = await http()
          .post(`${source.post}/final-approval`)
          .send({ ...approvalInput(source.captionRevisionId), tags })
          .expect(200);
        return z.object({ approval: z.record(z.string(), z.unknown()) }).parse(response.body)
          .approval;
      }

      await publish(third, []);
      await publish(first, ['Announcements', 'West']);
      const firstEvent = await publish(second, ['SpRiNg News', 'West']);
      await publish(foreign, ['Foreign']);
      const query = async (params: Record<string, string> = {}) =>
        page.parse((await http().get(library).query(params).expect(200)).body);
      const postIds = (result: z.infer<typeof page>) => result.items.map(({ post_id }) => post_id);
      const latest = await query({ limit: '1' });
      expect(postIds(latest)).toEqual([second.postId]);
      expect(latest).toMatchObject({ total: 3, tags: ['Announcements', 'SpRiNg News', 'West'] });
      const cursor = z.string().parse(latest.next_cursor);
      const remaining = await query({ cursor });
      expect(postIds(remaining)).toEqual([first.postId, third.postId]);
      expect(remaining.next_cursor).toBeNull();
      expect(postIds(await query({ q: 'sPrInG' }))).toEqual([second.postId, first.postId]);
      expect(postIds(await query({ tag: 'spRIng NEWS' }))).toEqual([second.postId]);
      expect(postIds(await query({ tag: 'spring' }))).toEqual([]);
      expect(postIds(await query({ q: '50%', tag: 'WEST' }))).toEqual([first.postId]);
      expect(postIds(await query({ q: '50_' }))).toEqual([]);
      expect(await query({ q: 'missing' })).toMatchObject({
        items: [],
        total: 3,
        tags: latest.tags,
      });
      await http().get(foreignLibrary).query({ cursor }).expect(404);
      await http().get(`${foreignLibrary}/${second.postId}`).expect(404);
      await http().post(`${foreignLibrary}/${second.postId}/new-draft`).send({}).expect(404);
      await http().get(`/brands/${randomUUID()}/library`).expect(404);

      await http()
        .put(`${second.path}/draft`)
        .send({ expected_revision: 1, document: { ...second.document, tokens_ref: 'new' } })
        .expect(200);
      await http()
        .get(`${second.post}/final-approval`)
        .expect(200)
        .expect(({ body }) => {
          expect(body).toHaveProperty('status', 'cancelled');
        });
      expect(postIds(await query({ cursor }))).toEqual([first.postId, third.postId]);
      expect(await query()).toMatchObject({ total: 2, tags: ['Announcements', 'West'] });
      await http().get(`${library}/${second.postId}`).expect(404);
      await http().post(`${library}/${second.postId}/new-draft`).send({}).expect(404);

      await http().post(`${second.path}/versions`).send({ expected_revision: 2 }).expect(201);
      await markRendered(second.postId, 2);
      const approved = await http()
        .post(`${second.post}/final-approval`)
        .send({ ...approvalInput(second.captionRevisionId), version_number: 2, tags: ['Summer'] })
        .expect(200);
      const { approval } = z
        .object({ approval: z.record(z.string(), z.unknown()) })
        .parse(approved.body);
      await http()
        .get(`${library}/${second.postId}`)
        .expect(200)
        .expect(({ body }) => {
          expect(body).toMatchObject({
            approval_history: [approval, firstEvent],
            caption_text: 'Trial week',
            document: { ...second.document, tokens_ref: 'new' },
            version_number: 2,
          });
        });
      await http()
        .put(`${second.post}/caption`)
        .send({ expected_revision: 2, text: 'Edited caption' })
        .expect(200);
      expect(postIds(await query())).toEqual([first.postId, third.postId]);
    });

    it('copies the brief, caption and assets into an editable draft that can be rendered and approved', async () => {
      const { brandId, postId, post, path, photo } = await setup();
      const { s3Key: photoKey } = await makePhotoEligible(brandId, photo);
      const library = `/brands/${brandId}/library`;
      const entry = `${library}/${postId}`;
      const copyRoute = `${entry}/new-draft`;
      const prices = [{ item: 'Trial', amount: 50, currency: 'USD' }];
      await http()
        .put(`${post}/brief`)
        .send({
          expected_revision: 1,
          package_version: 1,
          objective_id: null,
          segment_id: null,
          pillar_id: null,
          campaign_id: null,
          cta_id: null,
          customer_action: 'book',
          prices,
        })
        .expect(200);
      const fact = await insertFact(db, {
        brandId,
        statement: 'Certified coaches.',
        type: 'credential',
        status: 'confirmed',
        publicUse: 'yes',
      });
      await db.transaction((tx) =>
        captions.append(
          brandId,
          postId,
          2,
          {
            text: fact.statement,
            factIds: [fact.id],
            briefRevision: 2,
            approved: false,
          },
          tx,
        ),
      );
      const captionId = await approve(brandId, postId, post, 3);
      const mask = 'asset_gen_library_mask';
      const maskKey = `test/library/${postId}/mask.png`;
      const operationId = await recordProposal(
        brandId,
        'content.generate_visual_draft',
        {},
        'applied',
      );
      await db.insert(generatedAssets).values({
        brandId,
        assetId: mask,
        s3Key: maskKey,
        width: 1080,
        height: 1350,
        model: 'test',
        modelVersion: '1',
        seed: 1,
        operationId,
      });
      const background = designBackground(photo);
      const document = designDocument(postId, [
        { ...background, props: { ...background.props, mask_asset_id: mask } },
        designText(),
      ]);
      await designs.createFromProposal(brandId, postId, captionId, document);
      await http().post(`${path}/versions`).send({ expected_revision: 1 }).expect(201);
      const key = await markRendered(postId);
      const storage = app.get(SourceStorageProvider);
      const bytes = blankPng(1080, 1350);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      let copyKey: string | undefined;
      await storage.store(key, bytes, 'image/png');
      try {
        await http().post(`${post}/final-approval`).send(approvalInput(captionId)).expect(200);
        const originalPost: unknown = (await http().get(post).expect(200)).body;
        const originalCaption: unknown = (await http().get(`${post}/captions`).expect(200)).body;
        const originalDesign = z
          .looseObject({ versions: z.array(z.looseObject({ render: z.looseObject({}) })) })
          .parse((await http().get(path).expect(200)).body);
        const originalEntry: unknown = (await http().get(entry).expect(200)).body;
        expect(originalEntry).toMatchObject({
          post_id: postId,
          name: 'Spring trial week',
          version_number: 1,
          width: 1080,
          height: 1350,
        });
        const { preview_url } = z.object({ preview_url: z.url() }).parse(originalEntry);
        const preview = await fetch(preview_url);
        expect(preview.status).toBe(200);
        expect(preview.headers.get('content-disposition')).toBe('inline');
        expect(Buffer.from(await preview.arrayBuffer())).toEqual(bytes);

        await http().post(copyRoute).send({ name: ' ' }).expect(400);
        const copied: unknown = (
          await http().post(copyRoute).send({ name: 'A new trial' }).expect(201)
        ).body;
        const { id: copyId } = postResponse.parse(copied);
        expect(copyId).not.toBe(postId);
        expect(copied).toMatchObject({
          name: 'A new trial',
          state: 'drafting',
          brief: {
            revision: 1,
            package_version: z
              .object({ brief: z.object({ package_version: z.unknown() }) })
              .parse(originalPost).brief.package_version,
            customer_action: 'book',
            prices,
          },
        });
        const copy = `/brands/${brandId}/posts/${copyId}`;
        const copyDesign = `${copy}/design`;
        const copiedDocument = { ...document, post_id: copyId };
        const copyCaption = await captions.currentCaption(brandId, copyId);
        expect(copyCaption).toMatchObject({
          text: fact.statement,
          factIds: [fact.id],
          approved: false,
          revision: 1,
          briefRevision: 1,
        });
        expect(copyCaption?.id).not.toBe(captionId);
        await http().get(copyDesign).expect(200, {
          draft_revision: 1,
          document: copiedDocument,
          caption_revision_id: copyCaption?.id,
          caption_changed: true,
          versions: [],
        });
        await http()
          .get(`${copy}/final-approval`)
          .expect(200)
          .expect(({ body }) => {
            expect(body).toMatchObject({ status: 'none', approval: null, candidate: null });
          });
        expect(
          await db.select().from(designRenders).where(eq(designRenders.postId, copyId)),
        ).toEqual([]);
        await http().get(`${library}/${copyId}`).expect(404);

        const saved = { ...copiedDocument, tokens_ref: 'edited-copy' };
        await http()
          .put(`${copyDesign}/draft`)
          .send({ expected_revision: 1, document: saved })
          .expect(200);
        await http().post(`${copyDesign}/versions`).send({ expected_revision: 2 }).expect(409);
        const approvedCaption = await approve(brandId, copyId, copy, 1);
        await http()
          .post(`${copyDesign}/versions`)
          .send({ expected_revision: 2 })
          .expect(201)
          .expect(({ body }) => {
            expect(body).toMatchObject({
              caption_revision_id: approvedCaption,
              document: saved,
              render: { state: 'queued' },
            });
          });
        const [job] = await db.select().from(designRenders).where(eq(designRenders.postId, copyId));
        if (!job) throw new Error('Expected a render job for the copy');
        const renderer = { render: jest.fn(() => Promise.resolve(bytes)) };
        const processor = new DesignRenderProcessor(
          parseConfig({ ...process.env, RENDER_WEB_URL: 'http://render.example.test' }),
          app.get(DesignRendersRepository),
          app.get(SourceFileDesignAssetResolver),
          renderer,
          storage,
        );
        copyKey = `renders/${brandId}/${copyId}/1-${sha256}.png`;
        await processor.run(job);
        expect(renderer.render).toHaveBeenCalledWith(
          saved,
          expect.arrayContaining([
            expect.objectContaining({ assetId: photo, s3Key: photoKey }),
            expect.objectContaining({ assetId: mask, s3Key: maskKey }),
          ]),
          expect.any(AbortSignal),
        );
        await expect(storage.readUpload(copyKey)).resolves.toEqual({ bytes });
        await http()
          .post(`${copy}/final-approval`)
          .send(approvalInput(approvedCaption))
          .expect(200);
        await http().get(`${library}/${copyId}`).expect(200);
        expect((await http().get(post).expect(200)).body).toEqual(originalPost);
        expect((await http().get(`${post}/captions`).expect(200)).body).toEqual(originalCaption);
        expect((await http().get(path).expect(200)).body).toEqual({
          ...originalDesign,
          versions: originalDesign.versions.map((version) => ({
            ...version,
            render: { ...version.render, download_url: expect.any(String) as unknown },
          })),
        });
        expect((await http().get(entry).expect(200)).body).toEqual({
          ...z.looseObject({}).parse(originalEntry),
          preview_url: expect.any(String) as unknown,
        });
        await http()
          .post(copyRoute)
          .expect(201)
          .expect(({ body }) => {
            expect(body).toMatchObject({ name: 'Spring trial week', state: 'drafting' });
          });
      } finally {
        await storage.remove(key);
        if (copyKey) await storage.remove(copyKey);
      }
    });
  });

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
      sql`truncate design_versions, design_renders, post_final_approvals`,
    ]) {
      await expect(db.execute(statement).catch(databaseErrorCode)).resolves.toBe('55000');
    }
    await http().get(`${path}/versions/1`).expect(200);
  });

  it('recovers a lost enqueue, rechecks consent, then exports the retried version', async () => {
    const { path, brandId, postId, photo, create } = await setup();
    const { fileId, s3Key } = await makePhotoEligible(brandId, photo);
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
