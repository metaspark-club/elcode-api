import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { INestApplication } from '@nestjs/common';
import type { Express } from 'express';
import request from 'supertest';
import { z } from 'zod';
import { createHttpApp } from '../src/bootstrap.js';
import { parseConfig } from '../src/config/config.js';
import { BrandsRepository } from '../src/db/brands.repository.js';
import { SourcesRepository } from '../src/sources/sources.repository.js';
import { sha256 } from '../src/sources/sources.rules.js';
import { strategySections } from '../src/strategy/question-catalog.js';
import type { AnswerValue } from '../src/strategy/question-fields.js';
import { captureContractResponses } from './openapi-http.js';

describe('strategy identity assets against real Postgres', () => {
  let app: INestApplication<Server>;
  let sources: SourcesRepository;
  let brands: BrandsRepository;
  let validateResponses: () => void;
  const api = () => request(app.getHttpServer());
  const path = (brandId: string) => `/brands/${brandId}/strategy`;
  const createBrand = () =>
    brands.create({ name: 'Identity brand', slug: `assets-${randomUUID()}` });
  const logoValue = (asset_id: string) => ({
    's6.logos': [{ id: 'logo', variant: 'primary', asset_id }],
  });
  const fontValue = (asset_id: string) => ({
    's6.fonts': [{ id: 'font', family: 'Brand Sans', role: 'body', asset_id }],
  });
  const save = (
    brandId: string,
    questionId: string,
    value: AnswerValue,
    expected_revision = 0,
    decide_later = false,
  ) =>
    api()
      .put(`${path(brandId)}/answers/${questionId}`)
      .send({ value, expected_revision, decide_later });
  const publish = (brandId: string) =>
    api()
      .post(`${path(brandId)}/versions`)
      .send({ expected_version: 0 });
  const status = (brandId: string) => api().get(`${path(brandId)}/package`);
  const archive = (brandId: string, fileId: string, action: 'archive' | 'restore') =>
    api().post(`/brands/${brandId}/files/${fileId}/${action}`).expect(200);

  // Strategy needs stored records; source upload tests separately exercise S3 completion.
  async function stored(brandId: string, kind: 'photo' | 'font', previous?: string) {
    const bytes =
      kind === 'photo'
        ? Buffer.from('89504e470d0a1a0a0102', 'hex')
        : Buffer.from('000100000000000000000000', 'hex');
    return sources.transaction(async (tx) => {
      const file = previous
        ? await sources.lockFile(brandId, previous, tx)
        : await sources.createFile(brandId, { kind, name: `${kind} identity` }, tx);
      if (!file) throw new Error('Missing file');
      const revision = (file.currentRevision ?? 0) + 1;
      const row = await sources.createRevision(
        brandId,
        {
          fileId: file.id,
          revision,
          originalFilename: kind === 'photo' ? 'logo.png' : 'brand.ttf',
          sizeBytes: bytes.length,
          sha256: sha256(bytes),
          uploadKey: randomUUID(),
          s3Key: randomUUID(),
          processingState: 'pending',
        },
        tx,
      );
      const saved = await sources.markStored(row, kind === 'photo' ? 'image/png' : 'font/ttf', tx);
      return {
        file_id: file.id,
        revision: saved.revision,
        kind,
        name: file.name,
        mime_type: saved.mimeType,
        sha256: saved.sha256,
      };
    });
  }
  beforeAll(async () => {
    app = await createHttpApp(parseConfig(process.env), { write: () => undefined });
    validateResponses = captureContractResponses(app.getHttpAdapter().getInstance() as Express);
    await app.init();
    sources = app.get(SourcesRepository);
    brands = app.get(BrandsRepository);
  });
  afterAll(async () => {
    try {
      validateResponses();
    } finally {
      await app.close();
    }
  });

  it('validates ownership, current revision, archive status and the field kind with the specified errors', async () => {
    const brand = await createBrand();
    const other = await createBrand();
    const logo = await stored(brand.id, 'photo');
    const font = await stored(brand.id, 'font');
    const foreign = await stored(other.id, 'photo');
    const pending = await sources.transaction((tx) =>
      sources.createFile(brand.id, { name: 'Pending logo', kind: 'photo' }, tx),
    );
    for (const fileId of [randomUUID(), foreign.file_id, pending.id])
      await save(brand.id, '6.2', logoValue(fileId))
        .expect(400)
        .expect(({ body }) => {
          expect(body).toMatchObject({ error: { code: 'BAD_REQUEST', message: 'Unknown file' } });
        });
    await archive(brand.id, logo.file_id, 'archive');
    await save(brand.id, '6.2', logoValue(logo.file_id))
      .expect(400)
      .expect(({ body }) => {
        expect(body).toMatchObject({ error: { code: 'BAD_REQUEST', message: 'File is archived' } });
      });
    await save(brand.id, '6.2', logoValue(font.file_id))
      .expect(400)
      .expect(({ body }) => {
        expect(body).toMatchObject({
          error: { code: 'BAD_REQUEST', message: 'Choose an image file' },
        });
      });
    await archive(brand.id, logo.file_id, 'restore');
    await save(brand.id, '6.4', fontValue(logo.file_id))
      .expect(400)
      .expect(({ body }) => {
        expect(body).toMatchObject({
          error: { code: 'BAD_REQUEST', message: 'Choose a font file' },
        });
      });
    await save(brand.id, '6.2', logoValue(logo.file_id))
      .expect(200)
      .expect(({ body }) => {
        expect(body).toMatchObject({ state: 'answered', value: logoValue(logo.file_id) });
      });
    await save(brand.id, '6.4', fontValue(font.file_id)).expect(200);
    expect(await sources.linkedFiles(other.id, [logo.file_id, font.file_id])).toEqual([]);
    expect(await sources.linkedFiles(brand.id, [])).toEqual([]);
  });

  it('blocks an archived logo until restored and freezes linked revisions independently of replacements', async () => {
    const brand = await createBrand();
    const logo = await stored(brand.id, 'photo');
    const font = await stored(brand.id, 'font');
    for (const section of strategySections) {
      for (const question of section.questions) {
        const value =
          question.id === '6.2'
            ? logoValue(logo.file_id)
            : question.id === '6.4'
              ? fontValue(font.file_id)
              : {};
        await save(brand.id, question.id, value, 0, !['6.2', '6.4'].includes(question.id)).expect(
          200,
        );
      }
      if (section.id !== 'basics')
        await api()
          .post(`${path(brand.id)}/sections/${section.id}/review`)
          .send({
            answer_revisions: Object.fromEntries(section.questions.map((q) => [q.id, 1])),
          })
          .expect(200);
    }
    await status(brand.id)
      .expect(200)
      .expect(({ body }) => {
        expect(body).toMatchObject({ can_publish: true });
      });
    await archive(brand.id, logo.file_id, 'archive');
    await status(brand.id)
      .expect(200)
      .expect(({ body }) => {
        expect(body).toMatchObject({
          can_publish: false,
          blockers: [{ code: 'ASSET_ARCHIVED', question_id: '6.2', file_id: logo.file_id }],
        });
      });
    await publish(brand.id)
      .expect(409)
      .expect(({ body }) => {
        expect(body).toMatchObject({ error: { code: 'PUBLISH_BLOCKED' } });
      });
    await archive(brand.id, logo.file_id, 'restore');
    await status(brand.id)
      .expect(200)
      .expect(({ body }) => {
        expect(body).toMatchObject({ can_publish: true, blockers: [] });
      });
    const version: unknown = (await publish(brand.id).expect(201)).body;
    const frozen = z
      .object({
        assets: z.array(
          z.object({
            file_id: z.uuid(),
            revision: z.number(),
            kind: z.string(),
            name: z.string(),
            mime_type: z.string(),
            sha256: z.string(),
          }),
        ),
      })
      .parse(version);
    expect(frozen.assets).toEqual(
      [logo, font].toSorted((a, b) => a.file_id.localeCompare(b.file_id)),
    );
    await status(brand.id)
      .expect(200)
      .expect(({ body }) => {
        expect(body).toMatchObject({ draft_changed: false });
      });
    const second = await stored(brand.id, 'photo', logo.file_id);
    expect(second.revision).toBe(2);
    await api()
      .get(`${path(brand.id)}/versions/1`)
      .expect(200)
      .expect(({ body }) => {
        expect(body).toEqual(version);
      });
    await status(brand.id)
      .expect(200)
      .expect(({ body }) => {
        expect(body).toMatchObject({ draft_changed: true, can_publish: true, blockers: [] });
      });
  });
});
