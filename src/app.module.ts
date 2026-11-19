import { BrandsModule } from './db/brands.module.js';
import { AiIntegrationModule } from './ai-integration/ai-integration.module.js';
import { Module } from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import type { DestinationStream } from 'pino';
import { ConfigModule } from './config/config.module.js';
import type { AppConfig } from './config/config.js';
import { LoggingModule } from './logging/logging.module.js';
import { HealthModule } from './health/health.module.js';
import { HttpExceptionFilter } from './common/errors/http-exception.filter.js';

@Module({})
export class AppModule {
  static register(config: AppConfig, stream?: DestinationStream): DynamicModule {
    return {
      module: AppModule,
      imports: [
        ConfigModule.register(config),
        LoggingModule.register(stream),
        HealthModule,
        AiIntegrationModule,
        BrandsModule,
      ],
      providers: [{ provide: APP_FILTER, useClass: HttpExceptionFilter }],
    };
  }
}
