import { formatDatabaseError } from './database-error.js';
import { drizzle } from 'drizzle-orm/node-postgres';
import { parseConfig } from '../config/config.js';
import { createPool } from './database.module.js';
import { migrateDatabase } from './migrations.js';
const config = parseConfig(process.env);
const pool = createPool(config.DATABASE_URL, console.warn);
try {
  await migrateDatabase(drizzle(pool));
} catch (error) {
  console.error('Database migration failed:', formatDatabaseError(error, config.DATABASE_URL));
  process.exitCode = 1;
} finally {
  await pool.end();
}
