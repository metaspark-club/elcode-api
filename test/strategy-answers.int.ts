import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { and, asc, eq } from 'drizzle-orm';
import type { Server } from 'node:http';
import type { Express } from 'express';
import request from 'supertest';
import { z } from 'zod';
import { createHttpApp } from '../src/bootstrap.js';
import { parseConfig } from '../src/config/config.js';
import { BrandsRepository } from '../src/db/brands.repository.js';
import { DATABASE } from '../src/db/db.js';
import type { Db } from '../src/db/db.js';
import { strategyAnswerRevisions } from '../src/db/schema/strategy.js';
import { strategyQuestions } from '../src/strategy/question-catalog.js';
import { answerStates } from '../src/strategy/question-fields.js';
import { captureContractResponses } from './openapi-http.js';

const publicAnswer = z.strictObject({
  question_id: z.string(),
  state: z.enum(answerStates),
  revision: z.number().int(),
  value: z.record(z.string(), z.unknown()),
  updated_at: z.iso.datetime().nullable(),
});
const answerList = z.strictObject({ answers: z.array(publicAnswer) });
const body = {
  expected_revision: 0,
  decide_later: false,
  value: { 'p.name.display': 'Strategy name' },
};

describe('strategy answers against the real database', () => {
  let app: INestApplication<Server>;
  let db: Db;
  let brands: BrandsRepository;
  let validateResponses: () => void;
  const path = (brandId: string) => `/brands/${brandId}/strategy/answers`;
  const createBrand = () =>
    brands.create({ name: 'Sidebar name', slug: `strategy-${randomUUID()}` });

  beforeAll(async () => {
    app = await createHttpApp(parseConfig(process.env), { write: () => undefined });
    // Every real response below must match the API's own response schemas (D-28).
    validateResponses = captureContractResponses(app.getHttpAdapter().getInstance() as Express);
    await app.init();
    db = app.get<Db>(DATABASE);
    brands = app.get(BrandsRepository);
  });
  afterAll(async () => {
    await app.close();
    validateResponses();
  });

  it('serves the catalog', async () => {
    const response = await request(app.getHttpServer()).get('/strategy/questions').expect(200);
    const catalog = z
      .object({ sections: z.array(z.object({ questions: z.array(z.unknown()) })) })
      .parse(response.body);
    expect(catalog.sections).toHaveLength(8);
    expect(catalog.sections.flatMap((s) => s.questions)).toHaveLength(32);
  });
  it('lists every question as empty for a new brand', async () => {
    const brand = await createBrand();
    const response = await request(app.getHttpServer()).get(path(brand.id)).expect(200);
    expect(answerList.parse(response.body).answers).toEqual(
      strategyQuestions.map((q) => ({
        question_id: q.id,
        state: 'empty',
        revision: 0,
        value: {},
        updated_at: null,
      })),
    );
  });
  it('saves revisions with expected_revision', async () => {
    const brand = await createBrand();
    const first = await request(app.getHttpServer())
      .put(`${path(brand.id)}/B1`)
      .send(body)
      .expect(200);
    const saved = publicAnswer.parse(first.body);
    expect(saved).toMatchObject({
      question_id: 'B1',
      revision: 1,
      state: 'answered',
      value: body.value,
    });
    expect(saved.updated_at).not.toBeNull();
    const listed = await request(app.getHttpServer()).get(path(brand.id)).expect(200);
    expect(answerList.parse(listed.body).answers[0]).toEqual(saved);
    for (const revision of [0, 5]) {
      const conflict = await request(app.getHttpServer())
        .put(`${path(brand.id)}/B1`)
        .send({ ...body, expected_revision: revision })
        .expect(409);
      expect(conflict.body).toMatchObject({
        error: {
          code: 'REVISION_CONFLICT',
          message: 'The answer has changed since it was loaded.',
        },
      });
    }
    const second = await request(app.getHttpServer())
      .put(`${path(brand.id)}/B1`)
      .send({ ...body, expected_revision: 1 })
      .expect(200);
    expect(publicAnswer.parse(second.body).revision).toBe(2);
    const current = await request(app.getHttpServer()).get(path(brand.id)).expect(200);
    expect(answerList.parse(current.body).answers[0]).toEqual(publicAnswer.parse(second.body));
  });
  it('saves a maximal competitors answer written in multi-byte characters', async () => {
    const brand = await createBrand();
    const value = {
      's1.competitors': Array.from({ length: 10 }, () => ({
        id: randomUUID(),
        type: 'direct',
        name: '\u20ac'.repeat(200),
        website: '\u20ac'.repeat(200),
        offer: '\u20ac'.repeat(2_000),
        strengths: '\u20ac'.repeat(2_000),
        weaknesses: '\u20ac'.repeat(2_000),
      })),
    };
    const body = { expected_revision: 0, decide_later: false, value };
    expect(Buffer.byteLength(JSON.stringify(body))).toBeGreaterThan(102_400);
    const response = await request(app.getHttpServer())
      .put(`${path(brand.id)}/1.2`)
      .send(body)
      .expect(200);
    expect(publicAnswer.parse(response.body)).toMatchObject({
      question_id: '1.2',
      state: 'answered',
      revision: 1,
      value,
    });
  });

  it('allows one of two simultaneous saves', async () => {
    const brand = await createBrand();
    await request(app.getHttpServer())
      .put(`${path(brand.id)}/B1`)
      .send(body)
      .expect(200);
    const responses = await Promise.all(
      [1, 2].map((n) =>
        request(app.getHttpServer())
          .put(`${path(brand.id)}/B1`)
          .send({
            ...body,
            expected_revision: 1,
            value: { 'p.name.display': `Save ${String(n)}` },
          }),
      ),
    );
    expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(responses.find((r) => r.status === 409)?.body).toMatchObject({
      error: { code: 'REVISION_CONFLICT' },
    });
    const rows = await db
      .select()
      .from(strategyAnswerRevisions)
      .where(
        and(
          eq(strategyAnswerRevisions.brandId, brand.id),
          eq(strategyAnswerRevisions.questionId, 'B1'),
        ),
      )
      .orderBy(asc(strategyAnswerRevisions.revision));
    expect(rows.map((r) => r.revision)).toEqual([1, 2]);
    expect(rows[0]?.value).toEqual(body.value);
  });
  it('keeps typed text when deferred', async () => {
    const brand = await createBrand();
    const value = { 'p.name.variants': [{ id: 'draft', spelling: '  Draft  ' }] };
    const response = await request(app.getHttpServer())
      .put(`${path(brand.id)}/B1`)
      .send({ ...body, decide_later: true, value })
      .expect(200);
    expect(publicAnswer.parse(response.body)).toMatchObject({ state: 'decide_later', value });
  });
  it('keeps brands apart', async () => {
    const a = await createBrand();
    const b = await createBrand();
    await request(app.getHttpServer())
      .put(`${path(a.id)}/B1`)
      .send(body)
      .expect(200);
    const response = await request(app.getHttpServer()).get(path(b.id)).expect(200);
    expect(answerList.parse(response.body).answers[0]).toMatchObject({
      state: 'empty',
      revision: 0,
      value: {},
    });
    const other = { 'p.name.display': 'Other brand' };
    await request(app.getHttpServer())
      .put(`${path(b.id)}/B1`)
      .send({ ...body, value: other })
      .expect(200);
    const original = await request(app.getHttpServer()).get(path(a.id)).expect(200);
    expect(answerList.parse(original.body).answers[0]?.value).toEqual(body.value);
  });
  it('rejects unknown brands, unknown questions and invalid bodies', async () => {
    const brand = await createBrand();
    for (const id of [randomUUID(), 'not-a-uuid']) {
      const listed = await request(app.getHttpServer()).get(path(id)).expect(404);
      const saved = await request(app.getHttpServer())
        .put(`${path(id)}/B1`)
        .send(body)
        .expect(404);
      for (const response of [listed, saved])
        expect(response.body).toMatchObject({
          error: { code: 'NOT_FOUND', message: 'Brand not found' },
        });
    }
    for (const id of ['X9', 'too-long-question']) {
      const missing = await request(app.getHttpServer())
        .put(`${path(brand.id)}/${id}`)
        .send(body)
        .expect(404);
      expect(missing.body).toMatchObject({
        error: { code: 'NOT_FOUND', message: 'Question not found' },
      });
    }
    for (const invalid of [
      { expected_revision: 0, value: {} },
      { ...body, expected_revision: -1 },
      { ...body, extra: true },
      { ...body, value: { unknown: 'invalid' } },
    ]) {
      const response = await request(app.getHttpServer())
        .put(`${path(brand.id)}/B1`)
        .send(invalid)
        .expect(400);
      expect(response.body).toMatchObject({
        error: { code: 'BAD_REQUEST', message: 'Invalid answer' },
      });
    }
  });
  it('does not change the brand', async () => {
    const brand = await createBrand();
    await request(app.getHttpServer())
      .put(`${path(brand.id)}/B1`)
      .send(body)
      .expect(200);
    expect(await brands.getById(brand.id, brand.id)).toEqual(brand);
  });
});
