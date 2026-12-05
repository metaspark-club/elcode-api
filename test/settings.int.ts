import { randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { z } from 'zod';
import { AppModule } from '../src/app.module.js';
import { configureHttpApp } from '../src/bootstrap.js';
import { parseConfig } from '../src/config/config.js';
import { BrandsRepository } from '../src/db/brands.repository.js';
import { FACTS_CLOCK } from '../src/knowledge/facts.service.js';
import { captureContractResponses } from './openapi-http.js';

const settings = z.object({
  timezone: z.string(),
  default_customer_action: z.string(),
  revision: z.number(),
  updated_at: z.iso.datetime(),
});
const fact = z.object({ id: z.uuid(), revision: z.number(), eligible_now: z.boolean() });
describe('workspace settings against the real database', () => {
  let app: NestExpressApplication;
  let brands: BrandsRepository;
  let validateResponses: () => void;
  let now = new Date('2026-11-24T23:30:00Z');
  const http = () => request(app.getHttpServer());
  const get = async () => settings.parse((await http().get('/settings').expect(200)).body);
  const save = async (timezone: string) => {
    const current = await get();
    return http()
      .put('/settings')
      .send({ expected_revision: current.revision, timezone, default_customer_action: 'message' })
      .expect(200);
  };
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
    try {
      await save('Europe/London');
    } finally {
      await app.close();
      validateResponses();
    }
  });
  // Other suites (posts) save and restore the settings, so revisions count from where this
  // suite starts rather than from 1.
  let start = 1;
  it('starts with the workspace defaults', async () => {
    const initial = await get();
    expect(initial).toMatchObject({
      timezone: 'Europe/London',
      default_customer_action: 'message',
    });
    expect(initial.revision).toBeGreaterThanOrEqual(1);
    start = initial.revision;
  });
  it('saves a change and refuses a stale revision', async () => {
    const body = {
      expected_revision: start,
      timezone: 'Africa/Cairo',
      default_customer_action: 'call',
    };
    const saved = settings.parse((await http().put('/settings').send(body).expect(200)).body);
    expect(saved).toMatchObject({
      timezone: 'Africa/Cairo',
      default_customer_action: 'call',
      revision: start + 1,
    });
    expect(await get()).toEqual(saved);
    expect(
      (
        await http()
          .put('/settings')
          .send({ ...body, timezone: 'Asia/Riyadh' })
          .expect(409)
      ).body,
    ).toMatchObject({ error: { code: 'REVISION_CONFLICT' } });
    expect(await get()).toEqual(saved);
    const responses = await Promise.all(
      ['Europe/Paris', 'Asia/Riyadh'].map((timezone) =>
        http()
          .put('/settings')
          .send({ ...body, expected_revision: start + 1, timezone }),
      ),
    );
    expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await get()).revision).toBe(start + 2);
  });
  it('rejects invalid settings and saves nothing', async () => {
    const before = await get();
    const valid = {
      expected_revision: before.revision,
      timezone: before.timezone,
      default_customer_action: before.default_customer_action,
    };
    const withoutRevision = {
      timezone: valid.timezone,
      default_customer_action: valid.default_customer_action,
    };
    for (const body of [
      { ...valid, timezone: 'UTC' },
      { ...valid, timezone: 'Mars/Base' },
      { ...valid, default_customer_action: 'email' },
      withoutRevision,
      { ...valid, expected_revision: 0 },
      { ...valid, content_language: 'en' },
      {},
    ]) {
      expect((await http().put('/settings').send(body).expect(400)).body).toMatchObject({
        error: { code: 'BAD_REQUEST' },
      });
      expect(await get()).toEqual(before);
    }
  });
  it('decides fact dates with today in the workspace timezone', async () => {
    now = new Date('2026-11-24T23:30:00Z');
    const brand = await brands.create({ name: 'Settings facts', slug: 'settings-' + randomUUID() });
    const path = '/brands/' + brand.id + '/facts';
    const add = async (statement: string, dates: object) => {
      const created = fact.parse(
        (
          await http()
            .post(path)
            .send({ statement, type: 'proof', public_use: 'yes', ...dates })
            .expect(201)
        ).body,
      );
      return fact.parse(
        (
          await http()
            .post(path + '/' + created.id + '/confirm')
            .send({ expected_revision: created.revision })
            .expect(200)
        ).body,
      );
    };
    const ending = await add('Our studio offers group sessions.', { valid_to: '2026-11-24' });
    const starting = await add('Our studio offers personal coaching.', {
      valid_from: '2026-11-25',
    });
    for (const [timezone, eligible, ineligible] of [
      ['Europe/London', ending, starting],
      ['Africa/Cairo', starting, ending],
    ] as const) {
      await save(timezone);
      for (const initial of [ending, starting]) {
        const current = fact.parse(
          (
            await http()
              .get(path + '/' + initial.id)
              .expect(200)
          ).body,
        );
        expect(current.revision).toBe(initial.revision);
        expect(current.eligible_now).toBe(initial.id === eligible.id);
      }
      const listed = z.object({ facts: z.array(fact) }).parse(
        (
          await http()
            .get(path + '?eligible=true')
            .expect(200)
        ).body,
      );
      expect(listed.facts.map((f) => f.id)).toEqual([eligible.id]);
      expect(listed.facts.map((f) => f.id)).not.toContain(ineligible.id);
    }
  });
});
