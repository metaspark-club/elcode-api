import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { INestApplication } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import request from 'supertest';
import { z } from 'zod';
import { createHttpApp } from '../src/bootstrap.js';
import { parseConfig } from '../src/config/config.js';
import { BrandsRepository } from '../src/db/brands.repository.js';
import { DATABASE } from '../src/db/db.js';
import type { Db } from '../src/db/db.js';
import { aiOperations, inputSnapshots } from '../src/db/schema/ai-integration.js';
import { facts } from '../src/db/schema/facts.js';
import { evidenceItems, ingestionJobs, sourcePassages } from '../src/db/schema/ingestion.js';
import { strategySuggestionBatches } from '../src/db/schema/strategy-ai.js';
import { StrategyEvidenceRepository } from '../src/strategy/strategy-evidence.repository.js';

describe('strategy suggestion batches against Postgres', () => {
  let app: INestApplication<Server>;
  let db: Db;

  beforeAll(async () => {
    app = await createHttpApp(parseConfig(process.env), { write: () => undefined });
    await app.init();
    db = app.get<Db>(DATABASE);
  });

  afterAll(async () => {
    await app.close();
  });

  it('selects usable proposals only from the screened passage of the matching run', async () => {
    const brand = await app.get(BrandsRepository).create({
      name: 'Strategy evidence runs',
      slug: `strategy-evidence-runs-${randomUUID()}`,
    });
    const note = await request(app.getHttpServer())
      .post(`/brands/${brand.id}/notes`)
      .send({ name: 'Research', text: 'Original research.' })
      .expect(201);
    const { file } = z.object({ file: z.object({ id: z.uuid() }) }).parse(note.body);
    const [job] = await db
      .update(ingestionJobs)
      .set({ runNumber: 2, state: 'ready_for_review', step: 'extract_evidence' })
      .where(and(eq(ingestionJobs.brandId, brand.id), eq(ingestionJobs.fileId, file.id)))
      .returning();
    if (!job) throw new Error('Expected an ingestion job');
    const passage = {
      brandId: brand.id,
      fileId: file.id,
      revision: 1,
      ordinal: 1,
      language: 'en',
      locator: { page: null, page_end: null, heading_path: [], paragraph: 1, table: null },
      instructionLike: false,
    };
    await db.insert(sourcePassages).values([
      { ...passage, runNumber: 1, retired: true, text: 'Original research.' },
      { ...passage, runNumber: 2, text: 'Current research. Older finding. Fee is 50 per visit.' },
    ]);
    const evidence = {
      brandId: brand.id,
      fileId: file.id,
      revision: 1,
      operationId: job.operationId,
      passageOrdinal: 1,
      type: 'proof',
      supportLevel: 'documented',
      entities: [],
      fieldHints: [],
      sensitivity: 'public',
      confidence: 1,
    } satisfies Omit<typeof evidenceItems.$inferInsert, 'statement' | 'quote'>;
    await db.insert(evidenceItems).values([
      { ...evidence, runNumber: 1, statement: 'Original research.', quote: 'Original research.' },
      { ...evidence, runNumber: 2, statement: 'Current research.', quote: 'Current research.' },
      {
        ...evidence,
        runNumber: 2,
        status: 'rejected',
        statement: 'Older finding.',
        quote: 'Older finding.',
      },
      {
        ...evidence,
        runNumber: 2,
        statement: 'Fee is 50 per visit.',
        quote: 'Fee is 50 per visit.',
      },
    ]);
    const repository = app.get(StrategyEvidenceRepository);
    const selected = await db.transaction((tx) => repository.select(brand.id, tx));
    expect(selected.map(({ text }) => text)).toEqual(['Current research.']);
  });

  it('pins source-backed confirmed facts, budgets evidence by field, and isolates every batch by brand', async () => {
    const brands = app.get(BrandsRepository);
    const brand = await brands.create({
      name: 'Strategy facts',
      slug: `strategy-facts-${randomUUID()}`,
    });
    const other = await brands.create({
      name: 'Other strategy facts',
      slug: `strategy-facts-${randomUUID()}`,
    });
    const api = request(app.getHttpServer());
    const note = await api
      .post(`/brands/${brand.id}/notes`)
      .send({ name: 'Research', text: 'Grounded statement.' })
      .expect(201);
    const {
      file,
      revisions: [{ id: revisionId }],
    } = z
      .object({
        file: z.object({ id: z.uuid() }),
        revisions: z.tuple([z.object({ id: z.uuid() })]),
      })
      .parse(note.body);
    const usage = await api
      .put(`/brands/${brand.id}/files/${file.id}/revisions/1/usage`)
      .send({ expected_revision: null, decision: 'reference_only', rights_confirmed: false })
      .expect(200);
    await db.insert(sourcePassages).values({
      brandId: brand.id,
      fileId: file.id,
      revision: 1,
      ordinal: 1,
      language: 'en',
      locator: { page: null, page_end: null, heading_path: [], paragraph: 1, table: null },
      instructionLike: false,
      text: 'Grounded statement.',
    });
    const linked = {
      brandId: brand.id,
      type: 'proof',
      status: 'confirmed',
      publicUse: 'yes',
      sourceLocator: { source_revision_id: revisionId, quote: 'Grounded statement.' },
    } as const;
    const [match] = await db
      .insert(facts)
      .values({
        ...linked,
        statement: 'Grounded statement.',
        sourceLocator: { source_revision_id: revisionId },
        linkedFields: ['s1.category.name'],
        updatedAt: new Date(0),
      })
      .returning();
    const [competitorMatch] = await db
      .insert(facts)
      .values({
        ...linked,
        statement: 'A nearby competitor.',
        linkedFields: ['s1.competitors'],
        updatedAt: new Date(0),
      })
      .returning();
    await db.insert(facts).values([
      ...Array.from({ length: 45 }, (_, i) => ({
        ...linked,
        statement: `Source-backed statement ${String(i)}.`,
      })),
      { ...linked, publicUse: 'internal', statement: 'Private fact.' },
      { ...linked, validTo: '2000-01-01', statement: 'Expired fact.' },
      { ...linked, statement: 'Membership costs 50 EGP.' },
      { ...linked, statement: 'A guest pass is 50 per session.' },
      { ...linked, needsRecheck: true, statement: 'Needs re-check.' },
      { ...linked, sourceLocator: null, statement: 'Hand-entered fact.' },
      { ...linked, brandId: other.id, statement: 'Fact linked to a foreign source.' },
    ]);
    await api.post(`/brands/${brand.id}/strategy/suggestions/generate`).expect(409);
    expect(usage.body).toMatchObject({ decision: 'reference_only' });
    await api
      .put(`/brands/${brand.id}/files/${file.id}/revisions/1/usage`)
      .send({ expected_revision: 1, decision: 'use_in_posts', rights_confirmed: true })
      .expect(200);
    const response = await api
      .post(`/brands/${brand.id}/strategy/suggestions/generate`)
      .expect(202);
    const { operation_ids: ids } = z
      .object({ operation_ids: z.array(z.uuid()) })
      .parse(response.body);
    expect(ids.length).toBeGreaterThan(1);
    const blank = await api
      .put(`/brands/${brand.id}/strategy/answers/B1`)
      .send({ expected_revision: 0, value: {}, decide_later: false })
      .expect(200);
    expect(blank.body).toMatchObject({ revision: 1, state: 'empty' });
    const duplicate = await api
      .post(`/brands/${brand.id}/strategy/suggestions/generate`)
      .expect(202);
    const reused = z.object({ operation_ids: z.array(z.uuid()) }).parse(duplicate.body);
    expect(reused.operation_ids.toSorted()).toEqual(ids.toSorted());
    const rows = await db
      .select({
        id: aiOperations.id,
        input: inputSnapshots.input,
        pins: inputSnapshots.dependsOn,
        batch: strategySuggestionBatches,
      })
      .from(strategySuggestionBatches)
      .innerJoin(
        aiOperations,
        and(
          eq(aiOperations.id, strategySuggestionBatches.operationId),
          eq(aiOperations.brandId, strategySuggestionBatches.brandId),
        ),
      )
      .innerJoin(
        inputSnapshots,
        and(
          eq(inputSnapshots.id, aiOperations.snapshotId),
          eq(inputSnapshots.brandId, aiOperations.brandId),
        ),
      )
      .where(eq(strategySuggestionBatches.brandId, brand.id));
    expect(rows.map(({ id }) => id).sort()).toEqual(ids.sort());
    const fields = new Set<string>();
    for (const { input, batch, pins } of rows) {
      const parsed = z
        .object({
          questions: z
            .array(z.object({ field_key: z.string() }))
            .min(1)
            .max(5),
          evidence: z.array(z.object({ id: z.uuid(), text: z.string() })).length(40),
        })
        .parse(input);
      expect(pins).toEqual([
        { record_type: 'source_revision', record_id: revisionId, revision: 1 },
      ]);
      expect(parsed.evidence.map(({ text }) => text)).not.toEqual(
        expect.arrayContaining([
          expect.stringMatching(
            /50 EGP|50 per session|Needs re-check|Private|Expired|Hand-entered|foreign/,
          ),
        ]),
      );
      for (const { field_key } of parsed.questions) {
        expect(fields.has(field_key)).toBe(false);
        fields.add(field_key);
      }
      if (parsed.questions.some(({ field_key }) => field_key === 's1.category.name')) {
        expect(parsed.evidence[0]?.id).toBe(match?.id);
        expect(batch.sources[0]).toMatchObject({
          kind: 'fact',
          review_status: 'confirmed',
          fact_revision: 1,
          evidence_id: match?.id,
        });
      }
      if (parsed.questions.some(({ field_key }) => field_key === 's1.competitors')) {
        expect(parsed.evidence[0]?.id).toBe(competitorMatch?.id);
      }
    }
    await api.get(`/brands/${other.id}/operations/${ids[0] ?? ''}`).expect(404);
    await api
      .post(`/brands/${other.id}/strategy/suggestions/generate`)
      .send({ section_id: 's1' })
      .expect(409);
  });
});
