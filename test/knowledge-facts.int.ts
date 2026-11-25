import { randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { and, eq } from 'drizzle-orm';
import request from 'supertest';
import { z } from 'zod';
import { AppModule } from '../src/app.module.js';
import { configureHttpApp } from '../src/bootstrap.js';
import { parseConfig } from '../src/config/config.js';
import { BrandsRepository } from '../src/db/brands.repository.js';
import { DATABASE } from '../src/db/db.js';
import type { Db } from '../src/db/db.js';
import { facts } from '../src/db/schema/facts.js';
import { FACTS_CLOCK } from '../src/knowledge/facts.service.js';
import { captureContractResponses } from './openapi-http.js';

const factBody = { statement: 'We offer a free first session.', type: 'offer' };
const factId = z.object({ id: z.uuid() });
const listBody = z.object({ facts: z.array(z.unknown()) });

describe('facts against the real database', () => {
  let app: NestExpressApplication;
  let brands: BrandsRepository;
  let validateResponses: () => void;
  let now = new Date('2026-11-24T23:59:59Z');
  const path = (brandId: string) => `/brands/${brandId}/facts`;
  const http = () => request(app.getHttpServer());
  const createBrand = () => brands.create({ name: 'Fact brand', slug: `facts-${randomUUID()}` });
  const create = (brandId: string, body: object = factBody) =>
    http().post(path(brandId)).send(body);
  const confirm = (brandId: string, id: string, body: object) =>
    http()
      .post(`${path(brandId)}/${id}/confirm`)
      .send(body);
  const patch = (brandId: string, id: string, body: object) =>
    http()
      .patch(`${path(brandId)}/${id}`)
      .send(body);
  const get = (brandId: string, id: string) => http().get(`${path(brandId)}/${id}`);

  beforeAll(async () => {
    const config = { ...parseConfig(process.env), CORS_ORIGINS: ['https://web.example.test'] };
    const module = await Test.createTestingModule({
      imports: [AppModule.register(config, { write: () => undefined })],
    })
      .overrideProvider(FACTS_CLOCK)
      .useValue({ now: () => now })
      .compile();
    app = module.createNestApplication<NestExpressApplication>();
    validateResponses = captureContractResponses(app.getHttpAdapter().getInstance());
    configureHttpApp(app, config);
    await app.init();
    brands = app.get(BrandsRepository);
  });

  afterAll(async () => {
    await app.close();
    validateResponses();
  });

  it('creates a draft with sensitive defaults and allows a draft edit', async () => {
    const brand = await createBrand();
    const response = await create(brand.id, {
      ...factBody,
      statement: '  Open on Sundays. ',
    }).expect(201);
    const { id } = factId.parse(response.body);
    expect(response.body).toMatchObject({
      brand_id: brand.id,
      statement: 'Open on Sundays.',
      source: 'user_statement',
      type: 'offer',
      status: 'draft',
      public_use: 'internal',
      condition: null,
      valid_from: null,
      valid_to: null,
      support_level: 'stated',
      linked_fields: [],
      revision: 1,
    });
    expect((await get(brand.id, id).expect(200)).body).toEqual(response.body);
    const edited = await patch(brand.id, id, {
      expected_revision: 1,
      support_level: 'documented',
      linked_fields: ['s4.key_messages'],
    }).expect(200);
    expect(edited.body).toMatchObject({
      status: 'draft',
      public_use: 'internal',
      support_level: 'documented',
      linked_fields: ['s4.key_messages'],
      revision: 2,
    });
    expect(
      (
        await http()
          .get(`${path(brand.id)}?status=draft`)
          .expect(200)
      ).body,
    ).toEqual({
      facts: [edited.body],
    });
    expect(
      (
        await http()
          .get(`${path(brand.id)}?status=confirmed`)
          .expect(200)
      ).body,
    ).toEqual({
      facts: [],
    });
  });

  it('rejects missing use choices, blank conditions, reversed dates and the price type', async () => {
    const brand = await createBrand();
    const { id } = factId.parse((await create(brand.id).expect(201)).body);
    for (const body of [
      { expected_revision: 1 },
      { expected_revision: 1, public_use: 'conditional' },
      { expected_revision: 1, public_use: 'conditional', condition: '  ' },
      {
        expected_revision: 1,
        public_use: 'yes',
        valid_from: '2026-11-25',
        valid_to: '2026-11-24',
      },
    ]) {
      expect((await confirm(brand.id, id, body).expect(400)).body).toMatchObject({
        error: { code: 'BAD_REQUEST' },
      });
    }
    for (const body of [
      { ...factBody, type: 'price' },
      { ...factBody, public_use: 'yes' },
      { ...factBody, valid_from: '2026-11-25', valid_to: '2026-11-24' },
    ]) {
      expect((await create(brand.id, body).expect(400)).body).toMatchObject({
        error: { code: 'BAD_REQUEST' },
      });
    }
    await patch(brand.id, id, { expected_revision: 1, type: 'price' }).expect(400);
    await patch(brand.id, id, { expected_revision: 1 }).expect(400);
    await http()
      .get(`${path(brand.id)}?eligible=false`)
      .expect(400);
    await http()
      .get(`${path(brand.id)}?status=unknown`)
      .expect(400);
    expect((await get(brand.id, id).expect(200)).body).toMatchObject({
      status: 'draft',
      revision: 1,
    });
  });

  it('rejects price text on create, edit and confirm, and excludes legacy prices from eligibility', async () => {
    const brand = await createBrand();
    const priceError = { error: { code: 'PRICE_NOT_A_FACT' } };
    expect(
      (
        await create(brand.id, {
          ...factBody,
          statement: 'Membership costs 750 per month.',
        }).expect(400)
      ).body,
    ).toMatchObject(priceError);

    const { id } = factId.parse((await create(brand.id).expect(201)).body);
    expect(
      (
        await patch(brand.id, id, {
          expected_revision: 1,
          statement: 'Membership is 1,200 LE.',
        }).expect(400)
      ).body,
    ).toMatchObject(priceError);
    expect(
      (
        await confirm(brand.id, id, {
          expected_revision: 1,
          public_use: 'conditional',
          condition: 'Only at $20 per session.',
        }).expect(400)
      ).body,
    ).toMatchObject(priceError);

    const legacy = (values: Partial<typeof facts.$inferInsert>) =>
      app
        .get<Db>(DATABASE)
        .update(facts)
        .set(values)
        .where(and(eq(facts.brandId, brand.id), eq(facts.id, id)));
    await legacy({ statement: 'Membership is 1,200 LE.' });
    expect(
      (await confirm(brand.id, id, { expected_revision: 1, public_use: 'yes' }).expect(400)).body,
    ).toMatchObject(priceError);
    await legacy({ status: 'confirmed', publicUse: 'yes' });
    expect(
      (
        await http()
          .get(`${path(brand.id)}?eligible=true`)
          .expect(200)
      ).body,
    ).toEqual({ facts: [] });
    const fixed = await patch(brand.id, id, {
      expected_revision: 1,
      statement: 'The gym has 500 members.',
    }).expect(200);
    expect(
      (
        await http()
          .get(`${path(brand.id)}?eligible=true`)
          .expect(200)
      ).body,
    ).toEqual({
      facts: [fixed.body],
    });
  });

  it('confirms once and validates the merged edits without losing confirmation', async () => {
    const brand = await createBrand();
    const { id } = factId.parse((await create(brand.id).expect(201)).body);
    expect(
      (await confirm(brand.id, id, { expected_revision: 2, public_use: 'yes' }).expect(409)).body,
    ).toMatchObject({ error: { code: 'REVISION_CONFLICT' } });
    const confirmed = await confirm(brand.id, id, {
      expected_revision: 1,
      public_use: 'conditional',
      condition: 'During staffed hours',
      valid_from: '2026-11-24',
      valid_to: '2026-11-24',
    }).expect(200);
    expect(confirmed.body).toMatchObject({ status: 'confirmed', revision: 2 });
    expect(
      (await confirm(brand.id, id, { expected_revision: 2, public_use: 'yes' }).expect(409)).body,
    ).toMatchObject({ error: { code: 'FACT_ALREADY_CONFIRMED' } });
    await patch(brand.id, id, { expected_revision: 2, condition: null }).expect(400);
    await patch(brand.id, id, { expected_revision: 2, valid_from: '2026-11-25' }).expect(400);
    const changed = await patch(brand.id, id, {
      expected_revision: 2,
      statement: 'The first session is complimentary.',
      type: 'policy',
      public_use: 'yes',
      condition: null,
      valid_to: null,
    }).expect(200);
    expect(changed.body).toMatchObject({
      statement: 'The first session is complimentary.',
      type: 'policy',
      status: 'confirmed',
      public_use: 'yes',
      condition: null,
      valid_from: '2026-11-24',
      valid_to: null,
      revision: 3,
    });
    expect(
      (await patch(brand.id, id, { expected_revision: 2, statement: 'Stale' }).expect(409)).body,
    ).toMatchObject({ error: { code: 'REVISION_CONFLICT' } });
    expect((await get(brand.id, id).expect(200)).body).toEqual(changed.body);
  });

  it('accepts only one of two simultaneous changes at the same revision', async () => {
    const brand = await createBrand();
    const { id } = factId.parse((await create(brand.id).expect(201)).body);
    const responses = await Promise.all([
      confirm(brand.id, id, { expected_revision: 1, public_use: 'yes' }),
      patch(brand.id, id, { expected_revision: 1, statement: 'First session by appointment.' }),
    ]);
    expect(responses.map(({ status }) => status).sort()).toEqual([200, 409]);
    expect(responses.find(({ status }) => status === 409)?.body).toMatchObject({
      error: { code: 'REVISION_CONFLICT' },
    });
    expect((await get(brand.id, id).expect(200)).body).toEqual(
      responses.find(({ status }) => status === 200)?.body,
    );
  });

  it('scopes every route by brand and returns 404 for unknown brands or facts', async () => {
    const owner = await createBrand();
    const other = await createBrand();
    const original = await create(owner.id).expect(201);
    const { id } = factId.parse(original.body);
    const unknown = randomUUID();
    const confirmBody = { expected_revision: 1, public_use: 'yes' };
    const editBody = { expected_revision: 1, statement: 'Unowned edit' };
    await create(unknown).expect(404);
    await http().get(path(unknown)).expect(404);
    expect((await http().get(path(other.id)).expect(200)).body).toEqual({ facts: [] });
    for (const [brandId, candidateId] of [
      [other.id, id],
      [owner.id, unknown],
      [unknown, id],
      [owner.id, 'malformed'],
    ] as const) {
      for (const response of [
        await get(brandId, candidateId).expect(404),
        await confirm(brandId, candidateId, confirmBody).expect(404),
        await patch(brandId, candidateId, editBody).expect(404),
      ]) {
        expect(response.body).toMatchObject({ error: { code: 'NOT_FOUND' } });
      }
    }
    expect((await get(owner.id, id).expect(200)).body).toEqual(original.body);
  });

  it('uses the injected UTC date for inclusive, confirmed public or conditional candidates', async () => {
    const brand = await createBrand();
    const other = await createBrand();
    const add = async (brandId: string, usage: object): Promise<unknown> => {
      const { id } = factId.parse((await create(brandId).expect(201)).body);
      const body: unknown = (
        await confirm(brandId, id, { expected_revision: 1, ...usage }).expect(200)
      ).body;
      return body;
    };
    const unbounded = await add(brand.id, { public_use: 'yes' });
    const conditional = await add(brand.id, {
      public_use: 'conditional',
      condition: 'During staffed hours',
      valid_from: '2026-11-24',
      valid_to: '2026-11-24',
    });
    const future = await add(brand.id, { public_use: 'yes', valid_from: '2026-11-25' });
    await add(brand.id, { public_use: 'yes', valid_to: '2026-11-23' });
    await add(brand.id, { public_use: 'internal' });
    await add(other.id, { public_use: 'yes' });
    const { id } = factId.parse((await create(brand.id).expect(201)).body);
    await patch(brand.id, id, { expected_revision: 1, public_use: 'yes' }).expect(200);

    const candidates = async () => {
      const response = await http()
        .get(`${path(brand.id)}?eligible=true`)
        .expect(200);
      return listBody.parse(response.body).facts;
    };
    expect(await candidates()).toEqual([unbounded, conditional]);
    expect(
      (
        await http()
          .get(`${path(brand.id)}?status=draft&eligible=true`)
          .expect(200)
      ).body,
    ).toEqual({ facts: [] });
    now = new Date('2026-11-25T00:00:00Z');
    expect(await candidates()).toEqual([unbounded, future]);
  });

  it('includes PATCH in the CORS preflight methods', async () => {
    const response = await http()
      .options(`${path(randomUUID())}/${randomUUID()}`)
      .set('Origin', 'https://web.example.test')
      .set('Access-Control-Request-Method', 'PATCH')
      .expect(204);
    expect(response.get('access-control-allow-methods')?.split(',')).toContain('PATCH');
  });
});
