import { EventEmitter, once } from 'node:events';
import { HealthService } from '../src/health/health.service.js';
import { sql } from 'drizzle-orm';
import { DATABASE } from '../src/db/db.js';
import type { Db } from '../src/db/db.js';
import { PostgresHealthRepository } from '../src/health/postgres-health.repository.js';
import type { INestApplication } from '@nestjs/common';
import type { Server } from 'node:http';
import { Client } from 'pg';
import { HeadBucketCommand, S3Client } from '@aws-sdk/client-s3';
import { Redis } from 'ioredis';
import request from 'supertest';
import { createHttpApp } from '../src/bootstrap.js';
import { parseConfig } from '../src/config/config.js';

describe('foundation against Compose/CI services', () => {
  let app: INestApplication<Server>;
  const config = parseConfig(process.env);

  beforeAll(async () => {
    app = await createHttpApp(config, { write: () => undefined });
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('allows a normal shared database query to run beyond the readiness statement timeout', async () => {
    const db = app.get<Db>(DATABASE);
    await app.get(PostgresHealthRepository).check();
    await expect(db.execute(sql`SELECT pg_sleep(2)`)).resolves.toBeDefined();
  });

  it('keeps readiness independent when all application connections are held', async () => {
    const db = app.get<Db>(DATABASE);
    const acquiredGate = new EventEmitter();
    const releaseGate = new EventEmitter();
    const allAcquired = once(acquiredGate, 'ready');
    let acquired = 0;
    const holders = Array.from({ length: 10 }, () =>
      db.transaction(async () => {
        const released = once(releaseGate, 'release');
        acquired += 1;
        if (acquired === 10) acquiredGate.emit('ready');
        await released;
      }),
    );
    await allAcquired;
    try {
      const report = await app.get(HealthService).readiness();
      expect(report.dependencies.postgres).toBe('up');
    } finally {
      releaseGate.emit('release');
      await Promise.all(holders);
    }
  });

  it('serves readiness only after real Postgres, Redis and signed S3 HeadBucket succeed', async () => {
    await request(app.getHttpServer()).get('/health').expect(200, { status: 'ok' });
    await request(app.getHttpServer())
      .get('/health/ready')
      .expect(200, {
        status: 'ok',
        dependencies: { postgres: 'up', redis: 'up', s3: 'up' },
      });
  });

  it('can create the vector extension on PostgreSQL 18 without leaving schema changes', async () => {
    const client = new Client({
      connectionString: config.DATABASE_URL,
      connectionTimeoutMillis: 1500,
    });
    try {
      await client.connect();
      await client.query('BEGIN');
      await client.query('CREATE EXTENSION IF NOT EXISTS vector');
      const result = await client.query<{ value: string }>(
        "SELECT '[1,2,3]'::vector::text AS value",
      );
      expect(result.rows[0]?.value).toBe('[1,2,3]');
      const version = await client.query<{ server_version: string }>('SHOW server_version');
      expect(version.rows[0]?.server_version).toMatch(/^18\./);
    } finally {
      // ROLLBACK is safe even if the CREATE EXTENSION statement failed.
      await client.query('ROLLBACK').catch(() => undefined);
      await client.end();
    }
  });

  it('rejects S3 requests signed with an invalid secret', async () => {
    const client = new S3Client({
      endpoint: config.S3_ENDPOINT,
      region: config.AWS_REGION,
      forcePathStyle: true,
      maxAttempts: 1,
      credentials: {
        accessKeyId: config.AWS_ACCESS_KEY_ID,
        secretAccessKey: 'deliberately-incorrect-test-secret',
      },
    });
    try {
      await expect(
        client.send(new HeadBucketCommand({ Bucket: config.S3_BUCKET }), {
          abortSignal: AbortSignal.timeout(1500),
        }),
      ).rejects.toThrow();
    } finally {
      client.destroy();
    }
  });

  it('runs Redis with append-only persistence and no eviction', async () => {
    const client = new Redis(config.REDIS_URL, {
      lazyConnect: true,
      connectTimeout: 1500,
      commandTimeout: 1500,
      retryStrategy: () => null,
    });
    client.on('error', () => undefined);
    try {
      await client.connect();
      expect(await client.config('GET', 'appendonly')).toEqual(['appendonly', 'yes']);
      expect(await client.config('GET', 'maxmemory-policy')).toEqual([
        'maxmemory-policy',
        'noeviction',
      ]);
    } finally {
      client.disconnect();
    }
  });
});
