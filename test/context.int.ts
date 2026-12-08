import { createHash, randomUUID } from 'node:crypto';
import { freshnessChecker } from './operation-handlers.js';
import type { FreshnessChecker } from '../src/ai-integration/freshness-checker.js';
import type { Server } from 'node:http';
import type { INestApplication } from '@nestjs/common';
import { fixtures, validate } from '@elcode-org/contracts';
import type { IngestionDescribePhotoOutput } from '@elcode-org/contracts';
import { eq } from 'drizzle-orm';
import type { Express } from 'express';
import request from 'supertest';
import { z } from 'zod';
import { createHttpApp } from '../src/bootstrap.js';
import { parseConfig } from '../src/config/config.js';
import { ContextRepository } from '../src/context/context.repository.js';
import { BrandsRepository } from '../src/db/brands.repository.js';
import { DATABASE } from '../src/db/db.js';
import type { Db } from '../src/db/db.js';
import { aiOperations, inputSnapshots } from '../src/db/schema/ai-integration.js';
import { ingestionJobs, photoDescriptions } from '../src/db/schema/ingestion.js';
import { sourceUsageDecisions } from '../src/db/schema/source-usage.js';
import { sourceFiles, sourceRevisions } from '../src/db/schema/sources.js';
import { strategyAnswerRevisions, strategyPackageVersions } from '../src/db/schema/strategy.js';
import { IngestionRepository } from '../src/ingestion/ingestion.repository.js';
import { ConflictsRepository } from '../src/knowledge/conflicts.repository.js';
import { strategySections } from '../src/strategy/question-catalog.js';
import type { PackageContent } from '../src/strategy/strategy-package.rules.js';
import { insertFact } from './fact-fixtures.js';
import type { FactFixture } from './fact-fixtures.js';
import { captureContractResponses } from './openapi-http.js';
import { sampleAnswer } from './strategy-samples.js';

const preview = z.object({
  post_id: z.uuid(),
  brief_revision: z.number(),
  package_version: z.object({ id: z.uuid(), number: z.number() }),
  content_hash: z.string(),
  depends_on: z.array(
    z.object({ record_type: z.string(), record_id: z.string(), revision: z.number() }),
  ),
  snapshot: z.looseObject({
    content_hash: z.string(),
    fields: z.record(z.string(), z.unknown()),
    fact_ledger: z.array(z.looseObject({ fact_id: z.string(), condition: z.string().optional() })),
    retrieval_candidates: z.object({
      facts: z.array(z.looseObject({ fact_id: z.string() })),
      passages: z.array(z.unknown()),
      photos: z.array(z.looseObject({ asset_id: z.string(), source_revision_id: z.string() })),
      logos: z.array(z.looseObject({ asset_id: z.string() })),
    }),
    missing_context: z.array(z.string()),
  }),
});
type Preview = z.infer<typeof preview>;

const photoOutput = fixtures['ingestion-describe-photo-output']?.valid[
  'happy-path'
] as IngestionDescribePhotoOutput;

type Decision = 'use_in_posts' | 'reference_only' | 'do_not_use';
interface FileOptions {
  kind?: 'photo' | 'document' | 'font';
  decision?: Decision | null;
  consent?: 'yes' | 'no' | null;
  peoplePresent?: boolean | null;
  aiPeople?: number;
  described?: boolean;
  archived?: boolean;
}

describe('context builder against the real database', () => {
  let app: INestApplication<Server>;
  let db: Db;
  let brands: BrandsRepository;
  let freshness: FreshnessChecker;
  let validateResponses: () => void;
  const http = () => request(app.getHttpServer());

  /** A stored file revision, with its usage decision and photo description when asked. */
  async function addRevision(
    brandId: string,
    fileId: string,
    revision: number,
    options: FileOptions,
  ) {
    const kind = options.kind ?? 'photo';
    const [row] = await db
      .insert(sourceRevisions)
      .values({
        brandId,
        fileId,
        revision,
        originalFilename: kind === 'font' ? 'brand.woff2' : 'image.png',
        mimeType:
          kind === 'font' ? 'font/woff2' : kind === 'photo' ? 'image/png' : 'application/pdf',
        sizeBytes: 10,
        sha256: createHash('sha256').update(randomUUID()).digest('hex'),
        uploadKey: randomUUID(),
        s3Key: randomUUID(),
        processingState: 'stored',
      })
      .returning();
    if (!row) throw new Error('Missing revision');
    await db
      .update(sourceFiles)
      .set({ currentRevision: revision })
      .where(eq(sourceFiles.id, fileId));
    const decision = options.decision === undefined ? 'use_in_posts' : options.decision;
    if (decision)
      await db.insert(sourceUsageDecisions).values({
        brandId,
        fileId,
        sourceRevision: revision,
        revision: 1,
        decision,
        rightsConfirmed: true,
        peoplePresent: options.peoplePresent === undefined ? false : options.peoplePresent,
        peopleConsent: options.consent === undefined ? null : options.consent,
      });
    if (options.described ?? kind === 'photo') {
      const [snapshot] = await db
        .insert(inputSnapshots)
        .values({ brandId, input: {}, dependsOn: [], inputHash: 'a'.repeat(64) })
        .returning();
      if (!snapshot) throw new Error('Missing snapshot');
      const [operation] = await db
        .insert(aiOperations)
        .values({
          brandId,
          type: 'ingestion.describe_photo',
          state: 'succeeded',
          requestId: randomUUID(),
          snapshotId: snapshot.id,
          inputHash: 'a'.repeat(64),
          deadlineAt: new Date(Date.now() + 60_000),
        })
        .returning();
      if (!operation) throw new Error('Missing operation');
      await db.insert(ingestionJobs).values({
        brandId,
        fileId,
        revision,
        operationId: operation.id,
        state: 'ready_for_review',
        step: 'describe_photo',
      });
      await db.insert(photoDescriptions).values({
        brandId,
        fileId,
        revision,
        operationId: operation.id,
        output: { ...photoOutput, people: { ...photoOutput.people, count: options.aiPeople ?? 0 } },
      });
    }
    return row;
  }

  async function addFile(brandId: string, options: FileOptions = {}) {
    const [file] = await db
      .insert(sourceFiles)
      .values({
        brandId,
        name: 'file',
        kind: options.kind ?? 'photo',
        archived: options.archived ?? false,
      })
      .returning();
    if (!file) throw new Error('Missing file');
    const revision = await addRevision(brandId, file.id, 1, options);
    return { fileId: file.id, revisionId: revision.id };
  }

  const fact = (brandId: string, change: Partial<FactFixture> = {}) =>
    insertFact(db, {
      brandId,
      statement: 'Open every day from 6am',
      type: 'policy',
      status: 'confirmed',
      publicUse: 'yes',
      ...change,
    });

  /** A published version answering every question; it links the logo and font files. */
  async function publish(
    brandId: string,
    links: { factId: string; logo: { fileId: string }; font: { fileId: string } },
    number = 1,
  ) {
    const content: PackageContent = {
      schema_version: 3,
      gaps: ['4.5'],
      facts: [],
      assets: [
        {
          file_id: links.logo.fileId,
          revision: 1,
          kind: 'photo',
          name: 'logo',
          mime_type: 'image/png',
          sha256: 'a'.repeat(64),
        },
        {
          file_id: links.font.fileId,
          revision: 1,
          kind: 'font',
          name: 'font',
          mime_type: 'font/woff2',
          sha256: 'b'.repeat(64),
        },
      ],
      sections: strategySections.map((section) => ({
        section_id: section.id,
        review: null,
        questions: section.questions.map((question) => {
          const value = sampleAnswer(question, 'initial', links.factId, links.logo.fileId);
          const fonts = value['s6.fonts'];
          if (Array.isArray(fonts))
            for (const row of fonts) Object.assign(row as object, { asset_id: links.font.fileId });
          return {
            question_id: question.id,
            revision: 1,
            state: question.id === '4.5' ? ('decide_later' as const) : ('answered' as const),
            value,
          };
        }),
      })),
    };
    const [version] = await db
      .insert(strategyPackageVersions)
      .values({ brandId, number, content })
      .returning();
    if (!version) throw new Error('Missing version');
    return version;
  }

  async function createPost(brandId: string) {
    const body = z
      .object({ id: z.uuid(), brief: z.object({ revision: z.number() }) })
      .parse(
        (
          await http()
            .post(`/brands/${brandId}/posts`)
            .send({ name: 'Context post', package_version: 1 })
            .expect(201)
        ).body,
      );
    return body.id;
  }

  async function context(brandId: string, postId: string): Promise<Preview> {
    return preview.parse(
      (await http().get(`/brands/${brandId}/posts/${postId}/context`).expect(200)).body,
    );
  }

  beforeAll(async () => {
    app = await createHttpApp(parseConfig(process.env), { write: () => undefined });
    validateResponses = captureContractResponses(app.getHttpAdapter().getInstance() as Express);
    await app.init();
    db = app.get<Db>(DATABASE);
    brands = app.get(BrandsRepository);
    freshness = freshnessChecker(
      new BrandsRepository(db),
      new IngestionRepository(db),
      new ConflictsRepository(db),
      new ContextRepository(db),
    );
  });
  afterAll(async () => {
    await app.close();
  });
  afterEach(() => {
    validateResponses();
  });

  describe('a brand with eligible and ineligible records', () => {
    let brandId: string;
    let otherBrandId: string;
    let postId: string;
    const ids: Record<string, string> = {};
    let logo: { fileId: string; revisionId: string };
    let font: { fileId: string; revisionId: string };
    let result: Preview;

    beforeAll(async () => {
      brandId = (await brands.create({ name: 'Context brand', slug: `context-${randomUUID()}` }))
        .id;
      otherBrandId = (await brands.create({ name: 'Other brand', slug: `context-${randomUUID()}` }))
        .id;

      logo = await addFile(brandId, { kind: 'photo' });
      font = await addFile(brandId, { kind: 'font', described: false });
      const document = await addFile(brandId, { kind: 'document', described: false });
      const referenceDoc = await addFile(brandId, {
        kind: 'document',
        decision: 'reference_only',
        described: false,
      });
      const archivedDoc = await addFile(brandId, {
        kind: 'document',
        described: false,
        archived: true,
      });
      const replacedDoc = await addFile(brandId, { kind: 'document', described: false });
      await addRevision(brandId, replacedDoc.fileId, 2, { kind: 'document', described: false });

      ids.public = (await fact(brandId)).id;
      ids.conditional = (
        await fact(brandId, {
          publicUse: 'conditional',
          condition: 'New members only',
          validTo: '2099-12-31',
        })
      ).id;
      ids.sourced = (
        await fact(brandId, { sourceLocator: { source_revision_id: document.revisionId, page: 2 } })
      ).id;
      ids.unconfirmed = (await fact(brandId, { status: 'unconfirmed' })).id;
      ids.retired = (await fact(brandId, { status: 'retired' })).id;
      ids.internal = (await fact(brandId, { publicUse: 'internal' })).id;
      ids.expired = (await fact(brandId, { validTo: '2020-01-01' })).id;
      ids.future = (await fact(brandId, { validFrom: '2099-01-01' })).id;
      ids.recheck = (await fact(brandId, { needsRecheck: true })).id;
      ids.price = (await fact(brandId, { statement: 'Classes cost €20' })).id;
      ids.referenceSource = (
        await fact(brandId, { sourceLocator: { source_revision_id: referenceDoc.revisionId } })
      ).id;
      ids.archivedSource = (
        await fact(brandId, { sourceLocator: { source_revision_id: archivedDoc.revisionId } })
      ).id;
      ids.replacedSource = (
        await fact(brandId, { sourceLocator: { source_revision_id: replacedDoc.revisionId } })
      ).id;
      ids.otherBrandFact = (await fact(otherBrandId)).id;

      ids.photo = (await addFile(brandId)).fileId;
      ids.noDecision = (await addFile(brandId, { decision: null })).fileId;
      ids.referencePhoto = (await addFile(brandId, { decision: 'reference_only' })).fileId;
      ids.doNotUse = (await addFile(brandId, { decision: 'do_not_use' })).fileId;
      ids.noConsent = (
        await addFile(brandId, { peoplePresent: null, consent: 'no', aiPeople: 2 })
      ).fileId;
      ids.archivedPhoto = (await addFile(brandId, { archived: true })).fileId;
      ids.undescribed = (await addFile(brandId, { described: false })).fileId;
      const replaced = await addFile(brandId);
      await addRevision(brandId, replaced.fileId, 2, { decision: null });
      ids.replacedPhoto = replaced.fileId;
      ids.otherBrandPhoto = (await addFile(otherBrandId)).fileId;

      await publish(brandId, { factId: ids.public, logo, font });
      // A draft answer changed after publishing never reaches the snapshot.
      await db.insert(strategyAnswerRevisions).values({
        brandId,
        questionId: 'B1',
        revision: 2,
        state: 'answered',
        value: { 'p.name.display': 'Unpublished draft name' },
      });
      postId = await createPost(brandId);
      result = await context(brandId, postId);
    });

    it('returns a snapshot that matches the contract once an ID is added', () => {
      expect(
        validate('context-snapshot', { ...result.snapshot, snapshot_id: randomUUID() }),
      ).toEqual({
        valid: true,
      });
      expect(result.content_hash).toBe(result.snapshot.content_hash);
      expect(result.brief_revision).toBe(1);
      expect(result.package_version.number).toBe(1);
    });

    it('sends only the facts eligible today, conditional ones with their condition', () => {
      expect(result.snapshot.fact_ledger.map((item) => item.fact_id).sort()).toEqual(
        [ids.public, ids.conditional, ids.sourced].sort(),
      );
      expect(
        result.snapshot.fact_ledger.find((item) => item.fact_id === ids.conditional),
      ).toMatchObject({
        public_use: 'conditional',
        condition: 'New members only',
      });
      expect(
        result.snapshot.fact_ledger.find((item) => item.fact_id === ids.sourced),
      ).toMatchObject({
        source: { source_revision_id: expect.any(String) as string, locator: 'P1 · page 2' },
      });
      const sent = JSON.stringify(result);
      for (const key of [
        'unconfirmed',
        'retired',
        'internal',
        'expired',
        'future',
        'recheck',
        'price',
        'referenceSource',
        'archivedSource',
        'replacedSource',
        'otherBrandFact',
      ])
        expect({ key, sent: sent.includes(ids[key] ?? key) }).toEqual({ key, sent: false });
    });

    it('offers only eligible, described photos and the eligible linked logo', () => {
      expect(
        result.snapshot.retrieval_candidates.photos.map((photo) => photo.asset_id).sort(),
      ).toEqual([`asset_${ids.photo ?? ''}`]);
      expect(result.snapshot.retrieval_candidates.logos.map((item) => item.asset_id)).toEqual([
        `asset_${logo.fileId}`,
      ]);
      expect(result.snapshot.fields['s6.fonts']).toEqual([
        expect.objectContaining({ asset_id: `asset_${font.fileId}` }),
      ]);
      const sent = JSON.stringify(result);
      for (const key of [
        'noDecision',
        'referencePhoto',
        'doNotUse',
        'noConsent',
        'archivedPhoto',
        'undescribed',
        'replacedPhoto',
        'otherBrandPhoto',
      ])
        expect({ key, sent: sent.includes(ids[key] ?? key) }).toEqual({ key, sent: false });
    });

    it('carries the published answers, never the draft, and lists the known gaps', () => {
      expect(result.snapshot.fields['p.name.display']).not.toBe('Unpublished draft name');
      expect(result.snapshot.fields['s4.ctas']).toBeUndefined();
      expect(result.snapshot.missing_context).toEqual(['s4.ctas']);
      expect(result.snapshot.fields['s4.rtb']).toEqual([
        expect.objectContaining({ fact_id: ids.public }),
      ]);
    });

    it('depends on the version, the brief revision, every fact and every file revision sent', () => {
      const types = result.depends_on.map((dependency) => dependency.record_type);
      expect(types.filter((type) => type === 'package_version')).toHaveLength(1);
      expect(result.depends_on).toContainEqual({
        record_type: 'brief_revision',
        record_id: postId,
        revision: 1,
      });
      expect(types.filter((type) => type === 'fact')).toHaveLength(3);
      // The photo, the logo and the font.
      expect(types.filter((type) => type === 'source_revision')).toHaveLength(3);
    });

    it('reports a changed brief as stale and an unchanged one as fresh', async () => {
      const dependencies = (await context(brandId, postId)).depends_on;
      expect(await db.transaction((tx) => freshness.isFresh(brandId, dependencies, tx))).toBe(true);
      expect(await db.transaction((tx) => freshness.isFresh(otherBrandId, dependencies, tx))).toBe(
        false,
      );
      await http()
        .put(`/brands/${brandId}/posts/${postId}/brief`)
        .send({
          expected_revision: 1,
          package_version: 1,
          objective_id: null,
          segment_id: null,
          pillar_id: null,
          campaign_id: null,
          cta_id: null,
          customer_action: 'book',
          prices: [],
        })
        .expect(200);
      expect(await db.transaction((tx) => freshness.isFresh(brandId, dependencies, tx))).toBe(
        false,
      );
      expect((await context(brandId, postId)).brief_revision).toBe(2);
    });

    it('is 404 for another brand, and for an unknown post', async () => {
      await http().get(`/brands/${otherBrandId}/posts/${postId}/context`).expect(404);
      await http().get(`/brands/${brandId}/posts/${randomUUID()}/context`).expect(404);
      await http().get(`/brands/${brandId}/posts/not-a-uuid/context`).expect(404);
    });

    it('drops a replaced logo from everywhere in the snapshot', async () => {
      await addRevision(brandId, logo.fileId, 2, {});
      const after = await context(brandId, postId);
      expect(after.snapshot.retrieval_candidates.logos).toEqual([]);
      expect(after.snapshot.fields['s6.logos']).toBeUndefined();
      expect(JSON.stringify(after.snapshot.fields)).not.toContain(logo.fileId);
      // Its new revision is no longer the linked logo, so it is an eligible photo in its own right.
      expect(after.snapshot.retrieval_candidates.photos.map((photo) => photo.asset_id)).toContain(
        `asset_${logo.fileId}`,
      );
      expect(after.snapshot.content_hash).not.toBe(result.snapshot.content_hash);
    });
  });
});
