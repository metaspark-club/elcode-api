import { Inject, Injectable, Logger, Module } from '@nestjs/common';
import type { OnModuleDestroy } from '@nestjs/common';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { APP_CONFIG } from '../config/config.js';
import type { AppConfig } from '../config/config.js';
import { DATABASE } from './db.js';
import { formatDatabaseError } from './database-error.js';

function withWarnings(pool: Pool, databaseUrl: string, warn: (message: string) => void): Pool {
  pool.on('error', (error: Error) => {
    warn(`Postgres pool connection failed: ${formatDatabaseError(error, databaseUrl)}`);
  });
  return pool;
}

export function createPool(databaseUrl: string, warn: (message: string) => void): Pool {
  return withWarnings(
    new Pool({
      connectionString: databaseUrl,
      max: 10,
      connectionTimeoutMillis: 10_000,
      keepAlive: true,
    }),
    databaseUrl,
    warn,
  );
}

export function createProbePool(databaseUrl: string, warn: (message: string) => void): Pool {
  return withWarnings(
    new Pool({
      connectionString: databaseUrl,
      max: 2,
      connectionTimeoutMillis: 1500,
      query_timeout: 1500,
      statement_timeout: 1500,
      idleTimeoutMillis: 1000,
    }),
    databaseUrl,
    warn,
  );
}

@Injectable()
class DatabaseConnection implements OnModuleDestroy {
  private readonly logger = new Logger(DatabaseConnection.name);
  readonly pool: Pool;
  constructor(@Inject(APP_CONFIG) config: AppConfig) {
    this.pool = createPool(config.DATABASE_URL, (message) => {
      this.logger.warn(message);
    });
  }
  async onModuleDestroy(): Promise<void> {
    await this.pool.end();
  }
}
@Module({
  providers: [
    DatabaseConnection,
    {
      provide: DATABASE,
      inject: [DatabaseConnection],
      useFactory: (connection: DatabaseConnection) => drizzle(connection.pool),
    },
  ],
  exports: [DATABASE],
})
export class DatabaseModule {}
