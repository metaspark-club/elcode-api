import { randomUUID } from 'node:crypto';
import { Buffer } from 'node:buffer';
import type { Server } from 'node:http';
import type { INestApplication } from '@nestjs/common';
import type { Express } from 'express';
import request from 'supertest';
import { z } from 'zod';
import { createHttpApp } from '../src/bootstrap.js';
import { parseConfig } from '../src/config/config.js';
import { BrandsRepository } from '../src/db/brands.repository.js';
import { strategySections } from '../src/strategy/question-catalog.js';
import { answerState, answerValueSchema } from '../src/strategy/question-fields.js';
import type { AnswerValue, Field } from '../src/strategy/question-fields.js';
import { captureContractResponses } from './openapi-http.js';
import { answerable, sampleAnswer } from './strategy-samples.js';
import { sha256 } from '../src/sources/sources.rules.js';
import { cleanSourceObjects, sourceTestStorage } from './source-storage.js';

const answerSchema = z.object({
  question_id: z.string(),
  revision: z.number(),
  state: z.string(),
  value: z.record(z.string(), z.unknown()),
  updated_at: z.string().nullable(),
});
const answersSchema = z.object({ answers: z.array(answerSchema) });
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
  draft_changed: z.boolean(),
  can_publish: z.boolean(),
  latest_version: z
    .object({ id: z.string(), number: z.number(), published_at: z.string() })
    .nullable(),
  blockers: z.array(
    z.object({
      code: z.string(),
      section_id: z.string().optional(),
      question_id: z.string().optional(),
    }),
  ),
});
const reviewSchema = z.object({
  review_id: z.string(),
  section_id: z.string(),
  status: z.string(),
  answer_revisions: z.record(z.string(), z.number()),
  reviewed_at: z.string(),
});
const versionSchema = z.object({
  id: z.string(),
  number: z.number(),
  published_at: z.string(),
  gaps: z.array(z.string()),
  assets: z.array(
    z.object({
      file_id: z.uuid(),
      revision: z.number(),
      kind: z.enum(['photo', 'font']),
      name: z.string(),
      mime_type: z.string(),
      sha256: z.string(),
    }),
  ),
  facts: z.array(
    z.looseObject({
      fact_id: z.uuid(),
      revision: z.number(),
      statement: z.string(),
      type: z.string(),
      source: z.union([z.literal('user_statement'), z.object({ source_revision_id: z.uuid() })]),
      public_use: z.string(),
      condition: z.string().nullable(),
      valid_from: z.string().nullable(),
      valid_to: z.string().nullable(),
    }),
  ),
  sections: z.array(
    z.object({
      section_id: z.string(),
      review: z
        .object({ review_id: z.string(), with_gaps: z.boolean(), reviewed_at: z.string() })
        .nullable(),
      questions: z.array(answerSchema.omit({ updated_at: true })),
    }),
  ),
});
const versionListSchema = z.object({
  versions: z.array(
    z.object({
      id: z.string(),
      number: z.number(),
      published_at: z.string(),
      gap_count: z.number(),
    }),
  ),
});
const sectionIds = strategySections.filter((s) => s.id !== 'basics').map((s) => s.id);

describe('A1 strategy package end to end against the real database', () => {
  const config = parseConfig(process.env);
  const s3 = sourceTestStorage(config);
  const brandIds: string[] = [];
  let app: INestApplication<Server>;
  let validateResponses: () => void;
  let brands: BrandsRepository;
  const path = (brandId: string) => `/brands/${brandId}/strategy`;
  const createBrand = () => brands.create({ name: 'A1 brand', slug: `a1-${randomUUID()}` });
  async function save(
    brandId: string,
    questionId: string,
    expected_revision: number,
    value: AnswerValue,
    decide_later: boolean,
  ) {
    return answerSchema.parse(
      (
        await request(app.getHttpServer())
          .put(`${path(brandId)}/answers/${questionId}`)
          .send({ expected_revision, value, decide_later })
          .expect(200)
      ).body,
    );
  }
  async function revisions(brandId: string) {
    const body = answersSchema.parse(
      (
        await request(app.getHttpServer())
          .get(`${path(brandId)}/answers`)
          .expect(200)
      ).body,
    );
    return new Map(body.answers.map((a) => [a.question_id, a.revision]));
  }
  async function reviewSection(brandId: string, sectionId: string) {
    const current = await revisions(brandId);
    const section = strategySections.find((s) => s.id === sectionId);
    if (!section) throw new Error(`Missing section ${sectionId}`);
    return reviewSchema.parse(
      (
        await request(app.getHttpServer())
          .post(`${path(brandId)}/sections/${sectionId}/review`)
          .send({
            answer_revisions: Object.fromEntries(
              section.questions.map((q) => [q.id, current.get(q.id)]),
            ),
          })
          .expect(200)
      ).body,
    );
  }
  async function fillAll(brandId: string, { b1Name }: { b1Name?: string } = {}) {
    const bytes = Buffer.from('89504e470d0a1a0a0102', 'hex');
    const upload = z.object({ file: z.object({ id: z.uuid() }), upload_url: z.url() }).parse(
      (
        await request(app.getHttpServer())
          .post(`/brands/${brandId}/files`)
          .send({ name: 'A1 logo', kind: 'photo', size_bytes: bytes.length, sha256: sha256(bytes) })
          .expect(201)
      ).body,
    );
    brandIds.push(brandId);
    const put = await fetch(upload.upload_url, {
      method: 'PUT',
      body: new Uint8Array(bytes),
      signal: AbortSignal.timeout(10_000),
    });
    expect(put.status).toBe(200);
    await put.body?.cancel();
    await request(app.getHttpServer())
      .post(`/brands/${brandId}/files/${upload.file.id}/revisions/1/complete`)
      .expect(200);
    const fact = z.object({ id: z.uuid() }).parse(
      (
        await request(app.getHttpServer())
          .post('/brands/' + brandId + '/facts')
          .send({ statement: 'A1 confirmed proof', type: 'proof' })
          .expect(201)
      ).body,
    );
    await request(app.getHttpServer())
      .post('/brands/' + brandId + '/facts/' + fact.id + '/confirm')
      .send({ expected_revision: 1 })
      .expect(200);
    const saved = new Map<string, AnswerValue>();
    for (const question of strategySections.flatMap((s) => s.questions)) {
      const value =
        question.id === 'B1' && b1Name !== undefined
          ? { 'p.name.display': b1Name }
          : sampleAnswer(question, 'initial', fact.id, upload.file.id);
      const deferred = !answerable(question) || question.id === '7.2';
      const answer = await save(brandId, question.id, 0, value, deferred);
      expect(answer.state).toBe(deferred ? 'decide_later' : 'answered');
      saved.set(question.id, value);
    }
    return saved;
  }
  async function publishV1(brandId: string, options?: { b1Name?: string }) {
    const saved = await fillAll(brandId, options);
    for (const sectionId of sectionIds) await reviewSection(brandId, sectionId);
    const v1 = versionSchema.parse(
      (
        await request(app.getHttpServer())
          .post(`${path(brandId)}/versions`)
          .send({ expected_version: 0 })
          .expect(201)
      ).body,
    );
    return { saved, v1 };
  }
  beforeAll(async () => {
    app = await createHttpApp(parseConfig(process.env), { write: () => undefined });
    validateResponses = captureContractResponses(app.getHttpAdapter().getInstance() as Express);
    await app.init();
    brands = app.get(BrandsRepository);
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

  it('every question can be answered', () => {
    const questions = strategySections.flatMap((s) => s.questions);
    expect(questions.filter((q) => !answerable(q)).map((q) => q.id)).toEqual([]);
    const catalogKinds = new Set<string>();
    const sampledKinds = new Set<string>();
    const collect = (fields: readonly Field[], value: unknown) => {
      for (const field of fields) {
        catalogKinds.add(field.kind);
        const child: unknown =
          typeof value === 'object' && value !== null && !Array.isArray(value)
            ? Reflect.get(value, field.key)
            : undefined;
        if (child !== undefined) sampledKinds.add(field.kind);
        if (field.kind === 'group') collect(field.fields, child);
        if (field.kind === 'list' && Array.isArray(child))
          for (const row of child) collect(field.fields, row);
        if (field.kind === 'list' && !Array.isArray(child)) collect(field.fields, undefined);
      }
    };
    const logoId = randomUUID();
    for (const question of questions)
      collect(question.fields, sampleAnswer(question, 'initial', undefined, logoId));
    expect([...sampledKinds].sort()).toEqual([...catalogKinds].sort());
    for (const question of questions.filter(answerable)) {
      for (const variant of ['initial', 'edited'] as const) {
        const value = sampleAnswer(question, variant, undefined, logoId);
        expect({
          question: question.id,
          variant,
          state: answerState(question, value, false),
        }).toEqual({
          question: question.id,
          variant,
          state: 'answered',
        });
        expect({
          question: question.id,
          variant,
          valid: answerValueSchema(question).safeParse(value).success,
        }).toEqual({
          question: question.id,
          variant,
          valid: true,
        });
      }
    }
  });

  it('publishes v1 with real answers for every field kind and the deferred questions as gaps', async () => {
    const brand = await createBrand();
    const saved = await fillAll(brand.id);
    const status = packageSchema.parse(
      (
        await request(app.getHttpServer())
          .get(`${path(brand.id)}/package`)
          .expect(200)
      ).body,
    );
    expect(status.basics_complete).toBe(true);
    expect(status.blockers).toEqual(
      sectionIds.map((section_id) => ({ code: 'SECTION_NOT_REVIEWED', section_id })),
    );
    expect(
      (
        await request(app.getHttpServer())
          .post(`${path(brand.id)}/versions`)
          .send({ expected_version: 0 })
          .expect(409)
      ).body,
    ).toMatchObject({ error: { code: 'PUBLISH_BLOCKED' } });
    for (const sectionId of sectionIds) {
      expect((await reviewSection(brand.id, sectionId)).status).toBe(
        sectionId === 's7' ? 'reviewed_with_gaps' : 'reviewed',
      );
    }
    const v1 = versionSchema.parse(
      (
        await request(app.getHttpServer())
          .post(`${path(brand.id)}/versions`)
          .send({ expected_version: 0 })
          .expect(201)
      ).body,
    );
    expect(v1.number).toBe(1);
    const proof = z
      .object({ 's4.rtb': z.array(z.object({ fact_id: z.uuid() })) })
      .parse(saved.get('4.3'));
    expect(v1.facts).toEqual([
      {
        fact_id: proof['s4.rtb'][0]?.fact_id,
        revision: 2,
        statement: 'A1 confirmed proof',
        type: 'proof',
        source: 'user_statement',
        public_use: 'internal',
        condition: null,
        valid_from: null,
        valid_to: null,
        support_level: 'stated',
        evidence_id: null,
        needs_recheck: false,
      },
    ]);
    expect(v1.sections.map((s) => s.section_id)).toEqual(strategySections.map((s) => s.id));
    expect(v1.sections.flatMap((s) => s.questions)).toEqual(
      strategySections.flatMap((s) =>
        s.questions.map((q) => ({
          question_id: q.id,
          revision: 1,
          state: q.id === '7.2' ? 'decide_later' : 'answered',
          value: saved.get(q.id),
        })),
      ),
    );
    expect(v1.gaps).toEqual(['7.2']);
    for (const section of v1.sections) {
      if (section.section_id === 'basics') expect(section.review).toBeNull();
      else expect(section.review?.with_gaps).toBe(section.section_id === 's7');
    }
    expect(
      versionListSchema.parse(
        (
          await request(app.getHttpServer())
            .get(`${path(brand.id)}/versions`)
            .expect(200)
        ).body,
      ),
    ).toEqual({
      versions: [{ id: v1.id, number: 1, gap_count: 1, published_at: v1.published_at }],
    });
  });

  it('edits go into the draft and publish as v2 while v1 stays unchanged', async () => {
    const brand = await createBrand();
    const { saved, v1 } = await publishV1(brand.id);
    for (const id of ['1.1', '7.2', '2.1']) {
      const question = strategySections.flatMap((s) => s.questions).find((q) => q.id === id);
      if (!question) throw new Error(`Missing question ${id}`);
      await save(
        brand.id,
        id,
        1,
        sampleAnswer(question, id === '1.1' ? 'edited' : 'initial'),
        id === '2.1',
      );
    }
    const status = packageSchema.parse(
      (
        await request(app.getHttpServer())
          .get(`${path(brand.id)}/package`)
          .expect(200)
      ).body,
    );
    expect(status.sections.map((s) => [s.section_id, s.status])).toEqual([
      ['s1', 'ready'],
      ['s2', 'ready'],
      ['s3', 'reviewed'],
      ['s4', 'reviewed'],
      ['s5', 'reviewed'],
      ['s6', 'reviewed'],
      ['s7', 'ready'],
    ]);
    expect(status.draft_changed).toBe(true);
    expect(status.blockers).toEqual(
      ['s1', 's2', 's7'].map((section_id) => ({ code: 'SECTION_NOT_REVIEWED', section_id })),
    );
    expect(
      (
        await request(app.getHttpServer())
          .post(`${path(brand.id)}/versions`)
          .send({ expected_version: 1 })
          .expect(409)
      ).body,
    ).toMatchObject({ error: { code: 'PUBLISH_BLOCKED' } });
    for (const id of ['s1', 's2', 's7'])
      expect((await reviewSection(brand.id, id)).status).toBe(
        id === 's2' ? 'reviewed_with_gaps' : 'reviewed',
      );
    const v2 = versionSchema.parse(
      (
        await request(app.getHttpServer())
          .post(`${path(brand.id)}/versions`)
          .send({ expected_version: 1 })
          .expect(201)
      ).body,
    );
    expect(v2.number).toBe(2);
    expect(v2.facts).toEqual(v1.facts);
    expect(v2.sections.map((s) => [s.section_id, s.questions.map((q) => q.question_id)])).toEqual(
      v1.sections.map((s) => [s.section_id, s.questions.map((q) => q.question_id)]),
    );
    for (const entry of v2.sections.flatMap((s) => s.questions)) {
      const original = v1.sections
        .flatMap((s) => s.questions)
        .find((q) => q.question_id === entry.question_id);
      if (entry.question_id === '1.1') {
        const question = strategySections.flatMap((s) => s.questions).find((q) => q.id === '1.1');
        if (!question) throw new Error('Missing 1.1');
        expect(entry).toEqual({
          question_id: '1.1',
          revision: 2,
          state: 'answered',
          value: sampleAnswer(question, 'edited'),
        });
      } else if (entry.question_id === '7.2' || entry.question_id === '2.1') {
        expect(entry).toEqual({
          question_id: entry.question_id,
          revision: 2,
          state: entry.question_id === '2.1' ? 'decide_later' : 'answered',
          value: saved.get(entry.question_id),
        });
      } else expect(entry).toEqual(original);
    }
    expect(v2.gaps).toEqual(['2.1']);
    for (const id of ['s3', 's4', 's5', 's6'])
      expect(v2.sections.find((s) => s.section_id === id)?.review).toEqual(
        v1.sections.find((s) => s.section_id === id)?.review,
      );
    expect(
      (
        await request(app.getHttpServer())
          .get(`${path(brand.id)}/versions/1`)
          .expect(200)
      ).body,
    ).toEqual(v1);
    expect(
      versionListSchema.parse(
        (
          await request(app.getHttpServer())
            .get(`${path(brand.id)}/versions`)
            .expect(200)
        ).body,
      ),
    ).toEqual({
      versions: [v2, v1].map((v) => ({
        id: v.id,
        number: v.number,
        published_at: v.published_at,
        gap_count: 1,
      })),
    });
    expect(
      packageSchema.parse(
        (
          await request(app.getHttpServer())
            .get(`${path(brand.id)}/package`)
            .expect(200)
        ).body,
      ),
    ).toMatchObject({
      draft_changed: false,
      latest_version: { number: 2 },
      blockers: [{ code: 'NO_CHANGES' }],
    });
  });

  it('no strategy route reads or changes another brand', async () => {
    const a = await createBrand();
    const { v1: aV1 } = await publishV1(a.id, { b1Name: 'Brand A' });
    const question = strategySections.flatMap((s) => s.questions).find((q) => q.id === '1.1');
    if (!question) throw new Error('Missing 1.1');
    await save(a.id, '1.1', 1, sampleAnswer(question, 'edited'), false);
    await reviewSection(a.id, 's1');
    await request(app.getHttpServer())
      .post(`${path(a.id)}/versions`)
      .send({ expected_version: 1 })
      .expect(201);
    await save(a.id, '1.1', 2, sampleAnswer(question), false);
    const routes = ['/answers', '/package', '/versions', '/versions/1', '/versions/2'];
    const snapshot: unknown[] = [];
    for (const route of routes)
      snapshot.push(
        (
          await request(app.getHttpServer())
            .get(`${path(a.id)}${route}`)
            .expect(200)
        ).body,
      );
    const aFact = aV1.facts[0];
    if (!aFact) throw new Error('Missing A fact');
    const aFacts = (
      await request(app.getHttpServer())
        .get('/brands/' + a.id + '/facts')
        .expect(200)
    ).body as unknown;
    const b = await createBrand();
    expect(
      (
        await request(app.getHttpServer())
          .get('/brands/' + b.id + '/facts')
          .expect(200)
      ).body,
    ).toEqual({ facts: [] });
    await request(app.getHttpServer())
      .post('/brands/' + b.id + '/facts')
      .send({ statement: 'B private proof', type: 'proof' })
      .expect(201);
    await request(app.getHttpServer())
      .put('/brands/' + b.id + '/facts/' + aFact.fact_id)
      .send({
        expected_revision: aFact.revision,
        statement: 'Changed',
        type: 'proof',
        public_use: 'internal',
        condition: null,
        valid_from: null,
        valid_to: null,
      })
      .expect(404);
    for (const action of ['confirm', 'retire', 'restore'])
      await request(app.getHttpServer())
        .post('/brands/' + b.id + '/facts/' + aFact.fact_id + '/' + action)
        .send({ expected_revision: aFact.revision })
        .expect(404);
    expect(
      (
        await request(app.getHttpServer())
          .get('/brands/' + a.id + '/facts')
          .expect(200)
      ).body,
    ).toEqual(aFacts);
    const empty = answersSchema.parse(
      (
        await request(app.getHttpServer())
          .get(`${path(b.id)}/answers`)
          .expect(200)
      ).body,
    );
    expect(empty.answers).toEqual(
      strategySections.flatMap((s) =>
        s.questions.map((q) => ({
          question_id: q.id,
          state: 'empty',
          revision: 0,
          value: {},
          updated_at: null,
        })),
      ),
    );
    const emptyPackage = packageSchema.parse(
      (
        await request(app.getHttpServer())
          .get(`${path(b.id)}/package`)
          .expect(200)
      ).body,
    );
    expect(emptyPackage.sections.map((s) => s.status)).toEqual(sectionIds.map(() => 'not_ready'));
    expect(emptyPackage.latest_version).toBeNull();
    expect(
      (
        await request(app.getHttpServer())
          .get(`${path(b.id)}/versions`)
          .expect(200)
      ).body,
    ).toEqual({ versions: [] });
    for (const number of [1, 2])
      expect(
        (
          await request(app.getHttpServer())
            .get(`${path(b.id)}/versions/${String(number)}`)
            .expect(404)
        ).body,
      ).toMatchObject({ error: { code: 'NOT_FOUND', message: 'Version not found' } });
    const current = await revisions(a.id);
    const s1 = strategySections.find((s) => s.id === 's1');
    if (!s1) throw new Error('Missing s1');
    expect(
      (
        await request(app.getHttpServer())
          .post(`${path(b.id)}/sections/s1/review`)
          .send({
            answer_revisions: Object.fromEntries(
              s1.questions.map((q) => [q.id, current.get(q.id)]),
            ),
          })
          .expect(409)
      ).body,
    ).toMatchObject({ error: { code: 'REVISION_CONFLICT' } });
    const { v1: bV1 } = await publishV1(b.id, { b1Name: 'Brand B' });
    expect(bV1.number).toBe(1);
    expect(bV1.id).not.toBe(aV1.id);
    expect(
      bV1.sections.flatMap((s) => s.questions).find((q) => q.question_id === 'B1')?.value,
    ).toEqual({ 'p.name.display': 'Brand B' });
    expect(
      versionListSchema
        .parse(
          (
            await request(app.getHttpServer())
              .get(`${path(b.id)}/versions`)
              .expect(200)
          ).body,
        )
        .versions.map((v) => v.number),
    ).toEqual([1]);
    expect((await save(b.id, '1.1', 1, sampleAnswer(question, 'edited'), false)).revision).toBe(2);
    for (const [index, route] of routes.entries())
      expect(
        (
          await request(app.getHttpServer())
            .get(`${path(a.id)}${route}`)
            .expect(200)
        ).body,
      ).toEqual(snapshot[index]);
  });
});
