import process from 'node:process';
import { Client } from 'pg';
export default async function teardown() {
  const name = process.env.ELCODE_TEST_DATABASE_NAME;
  const original = process.env.ELCODE_TEST_ADMIN_URL;
  if (!name || !/^elcode_test_[a-f0-9]{32}$/.test(name) || !original)
    throw new Error('Missing test database ownership information');
  const admin = new Client({ connectionString: original });
  try {
    await admin.connect();
    await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
  } finally {
    await admin.end();
    process.env.DATABASE_URL = original;
    delete process.env.ELCODE_TEST_ADMIN_URL;
    delete process.env.ELCODE_TEST_DATABASE_NAME;
  }
}
