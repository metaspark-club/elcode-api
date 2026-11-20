import process from 'node:process';
import { URL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';

// Jest runs global setup outside its module mapper, so load the build that `pnpm test:int` makes
// first. The path is not a literal, so lint and typecheck don't need `dist/` to exist.
const built = '../dist/db/';
const { migrateDatabase } = (await import(
  `${built}migrations.js`
)) as typeof import('../src/db/migrations.js');
const { seedDatabase } = (await import(
  `${built}seed-data.js`
)) as typeof import('../src/db/seed-data.js');
export default async function setup() {
  const original = process.env.DATABASE_URL;
  if (!original) throw new Error('DATABASE_URL is required for integration tests');
  const url = new URL(original);
  const databaseName = `elcode_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new Client({ connectionString: original });
  let testClient: Client | undefined;
  let created = false;
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${databaseName}"`);
    created = true;
    url.pathname = `/${databaseName}`;
    testClient = new Client({ connectionString: url.href });
    await testClient.connect();
    await migrateDatabase(drizzle(testClient));
    await seedDatabase(drizzle(testClient));
    process.env.ELCODE_TEST_ADMIN_URL = original;
    process.env.ELCODE_TEST_DATABASE_NAME = databaseName;
    process.env.DATABASE_URL = url.href;
    process.env.QUEUE_PREFIX = databaseName;
  } catch (error) {
    await testClient?.end();
    testClient = undefined;
    if (created) await admin.query(`DROP DATABASE "${databaseName}" WITH (FORCE)`);
    throw error;
  } finally {
    await testClient?.end();
    await admin.end();
  }
}
