import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import type { Server } from 'node:http';
import request from 'supertest';
import { z } from 'zod';
import { createHttpApp } from '../src/bootstrap.js';
import { parseConfig } from '../src/config/config.js';
import { DuplicateRecordError } from '../src/common/errors/persistence.errors.js';
import { BrandsRepository } from '../src/db/brands.repository.js';
import { DATABASE } from '../src/db/db.js';
import type { Db } from '../src/db/db.js';
import { brands } from '../src/db/schema/brands.js';
import { EL_OS_BRAND_ID } from '../src/db/seed-data.js';

const publicBrand = z.strictObject({
  id: z.uuid(),
  slug: z.string(),
  name: z.string(),
  created_at: z.iso.datetime(),
});

describe('brand workspaces against the real database', () => {
  let app: INestApplication<Server>;
  let db: Db;
  let repository: BrandsRepository;

  beforeAll(async () => {
    app = await createHttpApp(parseConfig(process.env), { write: () => undefined });
    await app.init();
    db = app.get<Db>(DATABASE);
    repository = app.get(BrandsRepository);
  });

  afterAll(async () => {
    await app.close();
  });

  it('creates a brand and lists it with the seeded one, in name order', async () => {
    const suffix = randomUUID();
    const name = `Acme ${suffix}`;
    const response = await request(app.getHttpServer()).post('/brands').send({ name }).expect(201);
    const created = publicBrand.parse(response.body);
    expect(created).toMatchObject({ name, slug: `acme-${suffix}` });
    expect(created.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect((await repository.getById(created.id, created.id))?.revision).toBe(1);

    // Equal lower-cased names exercise the id tie-breaker; these slugs stay distinct.
    await repository.create({ name: `zeta ${suffix}`, slug: `zeta-${suffix}` });
    await repository.create({ name: `ZETA ${suffix}`, slug: `zeta-tie-${suffix}` });
    const listed = await request(app.getHttpServer()).get('/brands').expect(200);
    const items = z.strictObject({ brands: z.array(publicBrand) }).parse(listed.body).brands;
    expect(items).toContainEqual(created);
    expect(items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: EL_OS_BRAND_ID, slug: 'el-os', name: 'EL-OS' }),
      ]),
    );
    expect(items).toEqual(
      [...items].sort((a, b) => {
        const left = a.name.toLowerCase();
        const right = b.name.toLowerCase();
        return left < right ? -1 : left > right ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      }),
    );
  });

  it('rejects a second brand whose name gives the same slug', async () => {
    const suffix = randomUUID();
    await request(app.getHttpServer())
      .post('/brands')
      .send({ name: `Acme Run ${suffix}` })
      .expect(201);
    const response = await request(app.getHttpServer())
      .post('/brands')
      .send({ name: `acme  run ${suffix}` })
      .expect(409);
    expect(response.body).toMatchObject({ error: { code: 'BRAND_EXISTS' } });
  });

  it('creates exactly one brand from two simultaneous requests', async () => {
    const suffix = randomUUID();
    const responses = await Promise.all([
      request(app.getHttpServer())
        .post('/brands')
        .send({ name: `Concurrent ${suffix}` }),
      request(app.getHttpServer())
        .post('/brands')
        .send({ name: `Concurrent ${suffix}` }),
    ]);
    expect(responses.map(({ status }) => status).sort()).toEqual([201, 409]);
    expect(responses.find(({ status }) => status === 409)?.body).toMatchObject({
      error: { code: 'BRAND_EXISTS' },
    });
    expect(
      await db
        .select()
        .from(brands)
        .where(eq(brands.slug, `concurrent-${suffix}`)),
    ).toHaveLength(1);
  });

  it("does not read another brand's operation", async () => {
    const operation = await request(app.getHttpServer())
      .post(`/brands/${EL_OS_BRAND_ID}/operations`)
      .send({ type: 'system.echo', input: { message: 'brand isolation' } })
      .expect(202);
    const { operation_id: operationId } = z
      .object({ operation_id: z.uuid() })
      .parse(operation.body);
    const response = await request(app.getHttpServer())
      .post('/brands')
      .send({ name: `Other ${randomUUID()}` })
      .expect(201);
    const other = publicBrand.parse(response.body);
    const missing = await request(app.getHttpServer())
      .get(`/brands/${other.id}/operations/${operationId}`)
      .expect(404);
    expect(missing.body).toMatchObject({ error: { code: 'NOT_FOUND' } });
    await request(app.getHttpServer())
      .get(`/brands/${EL_OS_BRAND_ID}/operations/${operationId}`)
      .expect(200);
  });

  it('maps a taken slug to DuplicateRecordError in the repository', async () => {
    const data = { name: `Repository ${randomUUID()}`, slug: `repository-${randomUUID()}` };
    await repository.create(data);
    await expect(repository.create(data)).rejects.toThrow(DuplicateRecordError);
  });
});
