import { parseConfig } from '../src/config/config.js';
import { validEnv } from './fixtures.js';

describe('startup configuration', () => {
  it('parses CORS_ORIGINS into a list of exact origins', () => {
    expect(
      parseConfig({ ...validEnv, CORS_ORIGINS: 'http://localhost:5173, http://127.0.0.1:4173' })
        .CORS_ORIGINS,
    ).toEqual(['http://localhost:5173', 'http://127.0.0.1:4173']);
    expect(parseConfig(validEnv).CORS_ORIGINS).toEqual([]);
    expect(parseConfig({ ...validEnv, CORS_ORIGINS: '' }).CORS_ORIGINS).toEqual([]);
  });

  it('rejects CORS_ORIGINS items that are not plain origins', () => {
    for (const origin of [
      'http://localhost:5173/',
      'http://localhost:5173/path',
      'ftp://x',
      '*',
      'localhost:5173',
    ]) {
      expect(() => parseConfig({ ...validEnv, CORS_ORIGINS: origin })).toThrow(
        'Invalid configuration: CORS_ORIGINS',
      );
    }
  });

  it('defaults and parses the operation recovery timings', () => {
    expect(parseConfig(validEnv)).toMatchObject({
      OPERATION_LEASE_MS: 60_000,
      REAPER_INTERVAL_MS: 15_000,
      OPERATION_DEADLINE_MS: 600_000,
    });
    expect(
      parseConfig({
        ...validEnv,
        OPERATION_LEASE_MS: '1000',
        REAPER_INTERVAL_MS: '100',
        OPERATION_DEADLINE_MS: '2000',
      }),
    ).toMatchObject({
      OPERATION_LEASE_MS: 1000,
      REAPER_INTERVAL_MS: 100,
      OPERATION_DEADLINE_MS: 2000,
    });
  });

  it.each(['OPERATION_LEASE_MS', 'REAPER_INTERVAL_MS', 'OPERATION_DEADLINE_MS'])(
    'rejects invalid recovery timing %s',
    (name) => {
      for (const value of ['0', '-1', '1.5', 'invalid', '', 'Infinity', '99']) {
        expect(() => parseConfig({ ...validEnv, [name]: value })).toThrow(name);
      }
    },
  );

  it('defaults and parses the ingestion limits', () => {
    expect(parseConfig(validEnv)).toMatchObject({
      INGESTION_MAX_PAGES: 200,
      INGESTION_MIN_TEXT_COVERAGE: 0.2,
    });
    expect(
      parseConfig({
        ...validEnv,
        INGESTION_MAX_PAGES: '12',
        INGESTION_MIN_TEXT_COVERAGE: '0',
      }),
    ).toMatchObject({ INGESTION_MAX_PAGES: 12, INGESTION_MIN_TEXT_COVERAGE: 0 });
  });

  it.each([
    ['INGESTION_MAX_PAGES', ['0', '-1', '1.5', '']],
    ['INGESTION_MIN_TEXT_COVERAGE', ['-0.1', '1.1', '', ' ', 'Infinity']],
  ] as const)('rejects invalid values for %s', (name, values) => {
    for (const value of values) {
      expect(() => parseConfig({ ...validEnv, [name]: value })).toThrow(name);
    }
  });

  it('validates every configured value and defaults the HTTP port', () => {
    expect(parseConfig(validEnv).PORT).toBe(3000);
    expect(parseConfig(validEnv).QUEUE_PREFIX).toBe('elcode');
    expect(parseConfig({ ...validEnv, QUEUE_PREFIX: 'test-queue_1' }).QUEUE_PREFIX).toBe(
      'test-queue_1',
    );
  });

  it('names every bad variable without disclosing any submitted value', () => {
    expect(() =>
      parseConfig({ ...validEnv, DATABASE_URL: 'secret-bad-url', AI_SHARED_SECRET: '', PORT: '0' }),
    ).toThrow('Invalid configuration: AI_SHARED_SECRET, DATABASE_URL, PORT');
    expect(() => parseConfig({ ...validEnv, DATABASE_URL: 'secret-bad-url' })).not.toThrow(
      /secret-bad-url/,
    );
  });

  it.each(Object.keys(validEnv))('rejects a missing %s', (name) => {
    const env: NodeJS.ProcessEnv = { ...validEnv };
    env[name] = undefined;
    expect(() => parseConfig(env)).toThrow(name);
  });

  it.each([
    ['DATABASE_URL', 'https://example.com/db'],
    ['REDIS_URL', 'http://localhost:6379'],
    ['S3_ENDPOINT', 'file:///tmp/s3'],
    ['S3_BUCKET', 'INVALID BUCKET'],
    ['AI_SERVICE_URL', 'not-a-url'],
    ['AI_SERVICE_URL', 'http://ai.test/?key=value'],
    ['AI_SERVICE_URL', 'http://ai.test/#part'],
    ['CONTENT_AI_SERVICE_URL', 'http://content.test/base?key=value'],
    ['LOG_LEVEL', 'verbose'],
    ['PORT', '3000.5'],
    ['AWS_REGION', ' '],
    ['QUEUE_PREFIX', ''],
    ['QUEUE_PREFIX', 'Test'],
    ['QUEUE_PREFIX', '_test'],
    ['QUEUE_PREFIX', 'test:queue'],
    ['QUEUE_PREFIX', 'a'.repeat(65)],
  ])('rejects invalid %s', (name, value) => {
    expect(() => parseConfig({ ...validEnv, [name]: value })).toThrow(name);
  });
});
