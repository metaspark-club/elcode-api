import { Module } from '@nestjs/common';
import { PostsHttpModule } from '../content/posts-http.module.js';
import { BrandsModule } from '../db/brands.module.js';
import { FactsModule } from '../knowledge/facts.module.js';
import { StrategyPersistenceModule } from '../strategy/strategy-persistence.module.js';
import { RetrievalModule } from '../retrieval/retrieval.module.js';
import { ContextBuilder } from './context-builder.service.js';
import { ContextPersistenceModule } from './context-persistence.module.js';
import { ContextController } from './context.controller.js';

@Module({
  imports: [
    BrandsModule,
    ContextPersistenceModule,
    FactsModule,
    PostsHttpModule,
    StrategyPersistenceModule,
    RetrievalModule,
  ],
  controllers: [ContextController],
  providers: [ContextBuilder],
  exports: [ContextBuilder],
})
export class ContextModule {}
