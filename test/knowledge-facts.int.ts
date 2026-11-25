import { randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { z } from 'zod';
import { AppModule } from '../src/app.module.js';
import { configureHttpApp } from '../src/bootstrap.js';
import { parseConfig } from '../src/config/config.js';
import { BrandsRepository } from '../src/db/brands.repository.js';
import { DATABASE } from '../src/db/db.js';
import type { Db } from '../src/db/db.js';
import { FACTS_CLOCK } from '../src/knowledge/facts.service.js';
import { reviseFact } from './fact-fixtures.js';
import { captureContractResponses } from './openapi-http.js';

const factBody = { statement: 'We offer a free first session.', type: 'offer' };
const factId = z.object({ id: z.uuid() });
const fact = z.object({ id: z.uuid(), revision: z.number() });
const listBody = z.object({ facts: z.array(z.unknown()) });

describe('fact eligibility and prices against the real database', () => {
  let app: NestExpressApplication;
  let brands: BrandsRepository;
  let validateResponses: () => void;
  let now = new Date('2026-11-24T23:59:59Z');
  const path = (brandId: string) => `/brands/${brandId}/facts`;
  const http = () => request(app.getHttpServer());
  const createBrand = () => brands.create({ name: 'Fact brand', slug: `facts-${randomUUID()}` });
  const create = (brandId: string, body: object = factBody) =>
    http().post(path(brandId)).send(body);
  const confirm = (brandId: string, id: string, revision: number) =>
    http()
      .post(`${path(brandId)}/${id}/confirm`)
      .send({ expected_revision: revision });
  const update = (brandId: string, id: string, body: object) =>
    http()
      .put(`${path(brandId)}/${id}`)
      .send({
        statement: factBody.statement,
        type: factBody.type,
        public_use: 'internal',
        condition: null,
        valid_from: null,
        valid_to: null,
        ...body,
      });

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

  it('rejects price text on create, edit and confirm, and excludes stored prices from eligibility', async () => {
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
        await update(brand.id, id, {
          expected_revision: 1,
          statement: 'Membership is 1,200 LE.',
        }).expect(400)
      ).body,
    ).toMatchObject(priceError);
    expect(
      (
        await update(brand.id, id, {
          expected_revision: 1,
          public_use: 'conditional',
          condition: 'Only at $20 per session.',
        }).expect(400)
      ).body,
    ).toMatchObject(priceError);

    // Stored before D-23's checks: confirming is refused and it is never eligible.
    const db = app.get<Db>(DATABASE);
    await reviseFact(db, brand.id, id, { statement: 'Membership is 1,200 LE.' });
    expect((await confirm(brand.id, id, 2).expect(400)).body).toMatchObject(priceError);
    await reviseFact(db, brand.id, id, { status: 'confirmed', publicUse: 'yes' });
    expect(
      (
        await http()
          .get(`${path(brand.id)}?eligible=true`)
          .expect(200)
      ).body,
    ).toEqual({ facts: [] });
    const edited = fact.parse(
      (
        await update(brand.id, id, {
          expected_revision: 3,
          statement: 'The gym has 500 members.',
          public_use: 'yes',
        }).expect(200)
      ).body,
    );
    const fixed = await confirm(brand.id, id, edited.revision).expect(200);
    expect(
      (
        await http()
          .get(`${path(brand.id)}?eligible=true`)
          .expect(200)
      ).body,
    ).toEqual({ facts: [fixed.body] });
  });

  it('uses the injected UTC date for inclusive, confirmed public or conditional candidates', async () => {
    const brand = await createBrand();
    const other = await createBrand();
    const add = async (brandId: string, usage: object): Promise<unknown> => {
      const { id } = factId.parse(
        (await create(brandId, { ...factBody, ...usage }).expect(201)).body,
      );
      return (await confirm(brandId, id, 1).expect(200)).body;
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
    await create(brand.id, { ...factBody, public_use: 'yes' }).expect(201);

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
          .get(`${path(brand.id)}?status=unconfirmed&eligible=true`)
          .expect(200)
      ).body,
    ).toEqual({ facts: [] });
    now = new Date('2026-11-25T00:00:00Z');
    expect(await candidates()).toEqual([unbounded, { ...(future as object), eligible_now: true }]);
  });

  it('keeps linked fields and support level when an edit leaves them out', async () => {
    const brand = await createBrand();
    const { id } = factId.parse(
      (
        await create(brand.id, {
          ...factBody,
          support_level: 'documented',
          linked_fields: ['s3.hours'],
        }).expect(201)
      ).body,
    );
    const edited = await update(brand.id, id, { expected_revision: 1, public_use: 'yes' }).expect(
      200,
    );
    expect(edited.body).toMatchObject({
      revision: 2,
      support_level: 'documented',
      linked_fields: ['s3.hours'],
    });
  });
});
