import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { INestApplication } from '@nestjs/common';
import type { Express } from 'express';
import request from 'supertest';
import { z } from 'zod';
import { createHttpApp } from '../src/bootstrap.js';
import { parseConfig } from '../src/config/config.js';
import { BrandsRepository } from '../src/db/brands.repository.js';
import { captureContractResponses } from './openapi-http.js';

const factSchema = z.object({
  id: z.uuid(),
  revision: z.number(),
  status: z.string(),
  statement: z.string(),
  type: z.string(),
  source: z.string(),
  public_use: z.string(),
  condition: z.string().nullable(),
  valid_from: z.string().nullable(),
  valid_to: z.string().nullable(),
  eligible_now: z.boolean(),
  updated_at: z.string(),
});
const content = {
  statement: 'Made locally',
  type: 'proof',
  public_use: 'internal',
  condition: null,
  valid_from: null,
  valid_to: null,
};
describe('facts against the real database over HTTP', () => {
  let app: INestApplication<Server>;
  let brands: BrandsRepository;
  let validateResponses: () => void;
  const path = (brandId: string, factId?: string) =>
    `/brands/${brandId}/facts${factId === undefined ? '' : `/${factId}`}`;
  const brand = () => brands.create({ name: 'Facts brand', slug: `facts-${randomUUID()}` });
  async function add(brandId: string, body: object = { statement: 'Made locally', type: 'proof' }) {
    return factSchema.parse(
      (await request(app.getHttpServer()).post(path(brandId)).send(body).expect(201)).body,
    );
  }
  async function act(brandId: string, id: string, action: string, revision: number) {
    return factSchema.parse(
      (
        await request(app.getHttpServer())
          .post(`${path(brandId, id)}/${action}`)
          .send({ expected_revision: revision })
          .expect(200)
      ).body,
    );
  }
  async function edit(brandId: string, id: string, revision: number, changes: object = {}) {
    return factSchema.parse(
      (
        await request(app.getHttpServer())
          .put(path(brandId, id))
          .send({ ...content, expected_revision: revision, ...changes })
          .expect(200)
      ).body,
    );
  }
  beforeAll(async () => {
    app = await createHttpApp(parseConfig(process.env), { write: () => undefined });
    validateResponses = captureContractResponses(app.getHttpAdapter().getInstance() as Express);
    await app.init();
    brands = app.get(BrandsRepository);
  });
  afterAll(async () => {
    await app.close();
    validateResponses();
  });

  it('adds a fact as unconfirmed and internal only by default', async () => {
    const b = await brand();
    const fact = await add(b.id, { statement: '  Made locally  ', type: 'proof' });
    expect(fact).toMatchObject({
      ...content,
      revision: 1,
      status: 'unconfirmed',
      source: 'user_statement',
      eligible_now: false,
    });
    expect((await request(app.getHttpServer()).get(path(b.id)).expect(200)).body).toEqual({
      facts: [fact],
    });
  });
  it('confirms, edits and keeps or drops confirmation', async () => {
    const b = await brand();
    let fact = await add(b.id);
    fact = await act(b.id, fact.id, 'confirm', 1);
    expect(fact).toMatchObject({ status: 'confirmed', revision: 2, eligible_now: false });
    expect(await act(b.id, fact.id, 'confirm', 2)).toEqual(fact);
    fact = await edit(b.id, fact.id, 2, { public_use: 'yes' });
    expect(fact).toMatchObject({ status: 'confirmed', revision: 3, eligible_now: true });
    fact = await edit(b.id, fact.id, 3, { public_use: 'yes', valid_from: '2020-01-01' });
    expect(fact).toMatchObject({ status: 'confirmed', revision: 4 });
    fact = await edit(b.id, fact.id, 4, { statement: 'Made abroad' });
    expect(fact).toMatchObject({ status: 'unconfirmed', revision: 5 });
    fact = await edit(b.id, fact.id, 5, { statement: 'Made abroad' });
    expect(fact.revision).toBe(6);
  });
  it('retires and restores', async () => {
    const b = await brand();
    const fact = await add(b.id);
    const retired = await act(b.id, fact.id, 'retire', 1);
    expect(retired.status).toBe('retired');
    expect(await act(b.id, fact.id, 'retire', 2)).toEqual(retired);
    for (const action of ['update', 'confirm']) {
      const req =
        action === 'update'
          ? request(app.getHttpServer()).put(path(b.id, fact.id))
          : request(app.getHttpServer()).post(`${path(b.id, fact.id)}/confirm`);
      expect(
        (
          await req
            .send({ ...(action === 'update' ? content : {}), expected_revision: 2 })
            .expect(409)
        ).body,
      ).toMatchObject({
        error: {
          code: 'FACT_RETIRED',
          message: "A retired fact can't be changed. Restore it first.",
        },
      });
    }
    expect(await act(b.id, fact.id, 'retire', 2)).toEqual(retired);
    const restored = await act(b.id, fact.id, 'restore', 2);
    expect(restored).toMatchObject({ status: 'unconfirmed', revision: 3 });
    expect(await act(b.id, fact.id, 'restore', 3)).toEqual(restored);
  });
  it('rejects a stale expected_revision with 409 REVISION_CONFLICT', async () => {
    const b = await brand();
    const fact = await add(b.id);
    await act(b.id, fact.id, 'retire', 1);
    for (const action of ['update', 'confirm', 'retire', 'restore']) {
      const req =
        action === 'update'
          ? request(app.getHttpServer()).put(path(b.id, fact.id))
          : request(app.getHttpServer()).post(`${path(b.id, fact.id)}/${action}`);
      expect(
        (
          await req
            .send({ ...(action === 'update' ? content : {}), expected_revision: 1 })
            .expect(409)
        ).body,
      ).toMatchObject({
        error: { code: 'REVISION_CONFLICT', message: 'The fact has changed since it was loaded.' },
      });
    }
    expect(await act(b.id, fact.id, 'restore', 2)).toMatchObject({
      status: 'unconfirmed',
      revision: 3,
    });
  });
  it('two simultaneous edits append exactly one next revision', async () => {
    const b = await brand();
    const fact = await add(b.id);
    const responses = await Promise.all(
      ['First edit', 'Second edit'].map((statement) =>
        request(app.getHttpServer())
          .put(path(b.id, fact.id))
          .send({ ...content, statement, expected_revision: 1 }),
      ),
    );
    expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(responses.find((r) => r.status === 409)?.body).toMatchObject({
      error: { code: 'REVISION_CONFLICT' },
    });
    const current = z
      .object({ facts: z.array(factSchema) })
      .parse((await request(app.getHttpServer()).get(path(b.id)).expect(200)).body);
    expect(current.facts).toHaveLength(1);
    expect(current.facts[0]?.revision).toBe(2);
  });
  it("accepts only the brand's own facts in answers", async () => {
    const a = await brand();
    const b = await brand();
    const foreign = await add(a.id);
    const own = await add(b.id);
    for (const [factId, status] of [
      [foreign.id, 400],
      [randomUUID(), 400],
      [own.id, 200],
    ] as const) {
      const response = await request(app.getHttpServer())
        .put(`/brands/${b.id}/strategy/answers/4.3`)
        .send({
          expected_revision: 0,
          decide_later: false,
          value: { 's4.rtb': [{ id: 'r', statement: 'Proof', fact_id: factId }] },
        })
        .expect(status);
      expect(response.body).toMatchObject(
        status === 200
          ? { state: 'answered' }
          : { error: { code: 'BAD_REQUEST', message: 'Unknown fact' } },
      );
    }
  });
  it('rejects invalid facts with 400', async () => {
    const b = await brand();
    const fact = await add(b.id);
    for (const changes of [
      { statement: ' ' },
      { type: 'price' },
      { public_use: 'conditional' },
      { public_use: 'yes', condition: 'With permission' },
      { valid_from: '2026-12-02', valid_to: '2026-12-01' },
      { unknown: true },
      { statement: 'x'.repeat(301) },
      { valid_from: '2026-02-30' },
    ]) {
      for (const method of ['post', 'put'] as const) {
        const req = request(app.getHttpServer())[method](
          path(b.id, method === 'put' ? fact.id : undefined),
        );
        expect(
          (
            await req
              .send({
                ...content,
                ...(method === 'put' ? { expected_revision: 1 } : {}),
                ...changes,
              })
              .expect(400)
          ).body,
        ).toMatchObject({ error: { code: 'BAD_REQUEST', message: 'Invalid fact' } });
      }
    }
    for (const body of [
      {},
      { ...content, expected_revision: 1, condition: undefined },
      { expected_revision: 0 },
    ])
      await request(app.getHttpServer()).put(path(b.id, fact.id)).send(body).expect(400);
    for (const action of ['confirm', 'retire', 'restore'])
      await request(app.getHttpServer())
        .post(`${path(b.id, fact.id)}/${action}`)
        .send({ expected_revision: 1, unknown: true })
        .expect(400);
  });
  it('computes eligible_now from the dates', async () => {
    const b = await brand();
    const now = new Date();
    const date = (offset: number) =>
      new Date(now.getTime() + offset * 86400000).toISOString().slice(0, 10);
    // Offsets of two days keep each case true if the server's UTC date moves on by one day.
    for (const [dates, eligible] of [
      [{ valid_to: date(-2) }, false],
      [{ valid_from: date(-1), valid_to: date(2) }, true],
      [{ valid_from: date(2) }, false],
    ] as const) {
      const fact = await add(b.id, {
        ...content,
        public_use: 'conditional',
        condition: 'With permission',
        ...dates,
      });
      expect((await act(b.id, fact.id, 'confirm', 1)).eligible_now).toBe(eligible);
    }
  });
  it('keeps facts inside their brand', async () => {
    const a = await brand();
    const b = await brand();
    const fact = await add(a.id);
    expect((await request(app.getHttpServer()).get(path(b.id)).expect(200)).body).toEqual({
      facts: [],
    });
    for (const [brandId, id, message] of [
      [b.id, fact.id, 'Fact not found'],
      [randomUUID(), fact.id, 'Brand not found'],
      [a.id, randomUUID(), 'Fact not found'],
      [a.id, 'bad', 'Fact not found'],
      ['bad', 'bad', 'Brand not found'],
    ]) {
      for (const action of ['update', 'confirm', 'retire', 'restore']) {
        const req =
          action === 'update'
            ? request(app.getHttpServer()).put(path(brandId ?? '', id))
            : request(app.getHttpServer()).post(`${path(brandId ?? '', id)}/${action}`);
        expect(
          (
            await req
              .send({ ...(action === 'update' ? content : {}), expected_revision: 1 })
              .expect(404)
          ).body,
        ).toMatchObject({ error: { code: 'NOT_FOUND', message } });
      }
    }
    for (const id of [randomUUID(), 'bad']) {
      await request(app.getHttpServer()).get(path(id)).expect(404);
      await request(app.getHttpServer()).post(path(id)).send(content).expect(404);
    }
    expect((await request(app.getHttpServer()).get(path(a.id)).expect(200)).body).toEqual({
      facts: [fact],
    });
  });
});
