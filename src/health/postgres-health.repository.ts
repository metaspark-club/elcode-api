import { Inject, Injectable, Logger } from '@nestjs/common';
import type { OnModuleDestroy } from '@nestjs/common';
import type { Pool } from 'pg';
import { APP_CONFIG } from '../config/config.js';
import type { AppConfig } from '../config/config.js';
import { createProbePool } from '../db/database.module.js';

@Injectable()
export class PostgresHealthRepository implements OnModuleDestroy {
  private readonly logger = new Logger(PostgresHealthRepository.name);
  private readonly pool: Pool;
  constructor(@Inject(APP_CONFIG) config: AppConfig) {
    this.pool = createProbePool(config.DATABASE_URL, (message) => {
      this.logger.warn(message);
    });
  }
  async check(): Promise<void> {
    await this.pool.query('SELECT 1');
  }
  async onModuleDestroy(): Promise<void> {
    await this.pool.end();
  }
}
