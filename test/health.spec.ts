import { HealthService, READINESS_TIMEOUT_MS } from '../src/health/health.service.js';

describe('readiness', () => {
  it.each(['postgres', 'redis', 's3'])('reports %s down without exposing errors', async (down) => {
    const probe = (name: string) => () =>
      name === down ? Promise.reject(new Error('secret connection URL')) : Promise.resolve();
    const service = new HealthService({
      postgres: probe('postgres'),
      redis: probe('redis'),
      s3: probe('s3'),
    });
    const report = await service.readiness();
    expect(report.status).toBe('not_ready');
    expect(report.dependencies).toEqual({
      postgres: down === 'postgres' ? 'down' : 'up',
      redis: down === 'redis' ? 'down' : 'up',
      s3: down === 's3' ? 'down' : 'up',
    });
    expect(JSON.stringify(report)).not.toContain('secret');
  });

  it('reports a dependency that never responds down within the readiness bound', async () => {
    const service = new HealthService({
      postgres: () => new Promise<void>(() => undefined),
      redis: () => Promise.resolve(),
      s3: () => Promise.resolve(),
    });
    const startedAt = performance.now();
    const report = await service.readiness();
    expect(report.dependencies.postgres).toBe('down');
    expect(performance.now() - startedAt).toBeLessThan(READINESS_TIMEOUT_MS + 250);
  });
});
