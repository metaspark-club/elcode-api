import { z } from 'zod';
import { EL_OS_BRAND_ID } from '../../src/db/seed-data.js';
import { PipelineHarness } from './harness.js';

const harness = new PipelineHarness();
const request = (path: string, method: string, body?: object) =>
  harness.requestBrand(EL_OS_BRAND_ID, path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

beforeAll(async () => {
  await harness.start();
  await harness.startWorker();
});

afterAll(() => harness.stop());

it('creates, confirms and lists a date-valid candidate through the built API', async () => {
  const draft = await request('/facts', 'POST', {
    statement: 'Group sessions are available.',
    type: 'offer',
    public_use: 'conditional',
    condition: 'For groups of four or more.',
  });
  expect(draft.status).toBe(201);
  const data: unknown = await draft.json();
  expect(data).toMatchObject({ status: 'unconfirmed', public_use: 'conditional', revision: 1 });
  const { id } = z.object({ id: z.uuid() }).parse(data);

  const confirmed = await request(`/facts/${id}/confirm`, 'POST', {
    expected_revision: 1,
  });
  expect(confirmed.status).toBe(200);
  const fact: unknown = await confirmed.json();
  expect(fact).toMatchObject({
    id,
    status: 'confirmed',
    public_use: 'conditional',
    condition: 'For groups of four or more.',
    revision: 2,
  });

  const candidates = await request('/facts?eligible=true', 'GET');
  expect(candidates.status).toBe(200);
  expect(await candidates.json()).toEqual({ facts: [fact] });
});
