import { EL_OS_BRAND_ID } from '../../src/db/seed-data.js';
import { PipelineHarness } from './harness.js';

const harness = new PipelineHarness();

beforeAll(() => harness.start());
afterAll(() => harness.stop());

it('downloads brand-strategy.md for the seeded EL-OS brand from the built API', async () => {
  const request = (path: string, init?: RequestInit) =>
    harness.requestBrand(EL_OS_BRAND_ID, '/strategy' + path, init);
  const empty = await request('/export.md');
  expect(empty.status).toBe(409);
  expect(await empty.json()).toMatchObject({ error: { code: 'NOTHING_TO_EXPORT' } });

  const saved = await request('/answers/B1', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      expected_revision: 0,
      decide_later: false,
      value: { 'p.name.display': 'EL-OS' },
    }),
  });
  expect(saved.status).toBe(200);
  const response = await request('/export.md');
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toBe('text/markdown; charset=utf-8');
  expect(response.headers.get('content-disposition')).toBe(
    'attachment; filename="brand-strategy.md"',
  );
  const markdown = await response.text();
  expect(markdown).toContain('> **Draft, not published**\n\n- **Brand:** EL-OS');
  expect(markdown).toContain('- **Brand name:** EL-OS');
  expect(markdown).toContain('Content generation uses the JSON context snapshot.');
});
