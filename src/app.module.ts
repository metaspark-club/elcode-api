import { SettingsHttpModule } from './settings/settings-http.module.js';
import { PostsHttpModule } from './content/posts-http.module.js';
import { ContextModule } from './context/context.module.js';
import { CaptionsHttpModule } from './content/captions-http.module.js';
import { DesignsHttpModule } from './designs/designs-http.module.js';
import { OperationsHttpModule } from './ai-integration/operations-http.module.js';
import { BrandsHttpModule } from './brands/brands-http.module.js';
import { StrategyHttpModule } from './strategy/strategy-http.module.js';
import { SourcesHttpModule } from './sources/sources-http.module.js';
import { Module } from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import type { DestinationStream } from 'pino';
import { ConfigModule } from './config/config.module.js';
import type { AppConfig } from './config/config.js';
import { LoggingModule } from './logging/logging.module.js';
import { HealthModule } from './health/health.module.js';
import { HttpExceptionFilter } from './common/errors/http-exception.filter.js';
import { ConflictsHttpModule } from './knowledge/conflicts.module.js';
import { FollowUpHttpModule } from './knowledge/follow-up-http.module.js';

@Module({})
export class AppModule {
  static register(config: AppConfig, stream?: DestinationStream): DynamicModule {
    return {
      module: AppModule,
      imports: [
        ConfigModule.register(config),
        LoggingModule.register(stream),
        HealthModule,
        OperationsHttpModule,
        BrandsHttpModule,
        SettingsHttpModule,
        StrategyHttpModule,
        SourcesHttpModule,
        ConflictsHttpModule,
        FollowUpHttpModule,
        PostsHttpModule,
        ContextModule,
        CaptionsHttpModule,
        DesignsHttpModule,
      ],
      providers: [{ provide: APP_FILTER, useClass: HttpExceptionFilter }],
    };
  }
}
