import { Module } from '@nestjs/common';
import { PostsHttpModule } from '../content/posts-http.module.js';
import { BrandsModule } from '../db/brands.module.js';
import { WorkspaceSettingsModule } from '../db/workspace-settings.module.js';
import { FactsModule } from '../knowledge/facts.module.js';
import { StrategyPersistenceModule } from '../strategy/strategy-persistence.module.js';
import { CONTEXT_CLOCK, ContextBuilder } from './context-builder.service.js';
import type { ContextClock } from './context-builder.service.js';
import { ContextPersistenceModule } from './context-persistence.module.js';
import { ContextController } from './context.controller.js';

@Module({
  imports: [
    BrandsModule,
    ContextPersistenceModule,
    FactsModule,
    PostsHttpModule,
    StrategyPersistenceModule,
    WorkspaceSettingsModule,
  ],
  controllers: [ContextController],
  providers: [
    ContextBuilder,
    { provide: CONTEXT_CLOCK, useValue: { now: () => new Date() } satisfies ContextClock },
  ],
  exports: [ContextBuilder],
})
export class ContextModule {}
