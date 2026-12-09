import { Module } from '@nestjs/common';
import { BrandsServiceModule } from '../brands/brands-service.module.js';
import { BrandsModule } from '../db/brands.module.js';
import { DatabaseModule } from '../db/database.module.js';
import { WorkspaceSettingsModule } from '../db/workspace-settings.module.js';
import { StrategyPersistenceModule } from '../strategy/strategy-persistence.module.js';
import { PostsController } from './posts.controller.js';
import { PostsRepository } from './posts.repository.js';
import { PostsService } from './posts.service.js';

@Module({
  imports: [
    DatabaseModule,
    BrandsModule,
    BrandsServiceModule,
    WorkspaceSettingsModule,
    StrategyPersistenceModule,
  ],
  controllers: [PostsController],
  providers: [PostsRepository, PostsService],
  exports: [PostsRepository],
})
export class PostsHttpModule {}
