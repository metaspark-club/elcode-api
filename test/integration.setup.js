import process from 'node:process';
import { URL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrateDatabase } from '../dist/db/migrations.js';
import { seedDatabase } from '../dist/db/seed-data.js';
export default async function setup() {
  const original = process.env.DATABASE_URL;
  if (!original) throw new Error('DATABASE_URL is required for integration tests');
  const url = new URL(original);
  const databaseName = `elcode_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new Client({ connectionString: original });
  let testClient;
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
