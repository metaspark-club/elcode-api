import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { parseConfig } from '../../src/config/config.js';
import { contractBody, ingestionBrand, processing, uploadPhoto } from '../ingestion-http.js';
import { syntheticPhoto } from '../source-samples.js';
import { cleanSourceObjects, sourceTestStorage } from '../source-storage.js';
import { PipelineHarness, poll } from './harness.js';

const realService = process.env.PHOTO_DESCRIPTION_REAL_E2E === '1' ? it : it.skip;

realService(
  'describes a synthetic PNG through the real ingestion service',
  async () => {
    const config = parseConfig(process.env);
    const storage = sourceTestStorage(config);
    const harness = new PipelineHarness();
    let brandId: string | undefined;
    try {
      await harness.start({}, {}, 'http://127.0.0.1:8001');
      const id = await ingestionBrand(harness, `Real photo ingestion ${randomUUID()}`);
      brandId = id;
      const { fileId, revisionPath } = await uploadPhoto(
        harness,
        id,
        'yellow-circle.png',
        syntheticPhoto,
      );
      await harness.startWorker();
      const state = await poll(
        () => processing(harness, id, fileId),
        (file) => file !== undefined && file.state !== 'stored' && file.state !== 'analysing',
        120_000,
        500,
      );
      expect(state).toMatchObject({
        state: 'ready_for_review',
        step: 'describe_photo',
        error_reason: null,
      });
      const result = await contractBody(
        await harness.requestBrand(id, `${revisionPath}/photo-description`),
        200,
        'api-source-photo-description',
      );
      const { photo_description: description } = z
        .object({
          photo_description: z.object({ description: z.string(), people: z.unknown() }),
        })
        .parse(result);
      expect(description.description).toMatch(/\S/u);
      expect(description.people).toEqual({
        count: 0,
        faces_visible: false,
        minors_possible: false,
      });
    } finally {
      try {
        await harness.stop();
        if (brandId) await cleanSourceObjects(storage, config.S3_BUCKET, brandId);
      } finally {
        storage.destroy();
      }
    }
  },
  155_000,
);
