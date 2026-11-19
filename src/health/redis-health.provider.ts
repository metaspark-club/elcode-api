import { Inject, Injectable } from '@nestjs/common';
import { Redis } from 'ioredis';
import { APP_CONFIG } from '../config/config.js';
import type { AppConfig } from '../config/config.js';

@Injectable()
export class RedisHealthProvider {
  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  async check(): Promise<void> {
    const client = new Redis(this.config.REDIS_URL, {
      lazyConnect: true,
      connectTimeout: 1000,
      commandTimeout: 1000,
      retryStrategy: () => null,
      maxRetriesPerRequest: 0,
      enableOfflineQueue: false,
    });
    client.on('error', () => undefined);
    const timer = setTimeout(() => {
      client.disconnect();
    }, 1500);
    try {
      await client.connect();
      await client.ping();
    } finally {
      clearTimeout(timer);
      client.disconnect();
    }
  }
}
