import { Module } from '@nestjs/common';
import { HealthController } from './health.controller.js';
import { HEALTH_CHECKS, HealthService } from './health.service.js';
import { PostgresHealthRepository } from './postgres-health.repository.js';
import { RedisHealthProvider } from './redis-health.provider.js';
import { S3HealthProvider } from './s3-health.provider.js';

@Module({
  controllers: [HealthController],
  providers: [
    HealthService,
    PostgresHealthRepository,
    RedisHealthProvider,
    S3HealthProvider,
    {
      provide: HEALTH_CHECKS,
      inject: [PostgresHealthRepository, RedisHealthProvider, S3HealthProvider],
      useFactory: (
        postgres: PostgresHealthRepository,
        redis: RedisHealthProvider,
        s3: S3HealthProvider,
      ) => ({
        postgres: () => postgres.check(),
        redis: () => redis.check(),
        s3: () => s3.check(),
      }),
    },
  ],
})
export class HealthModule {}
