import { Module } from '@nestjs/common';
import { BrandsServiceModule } from '../brands/brands-service.module.js';
import { AiIntegrationModule } from '../ai-integration/ai-integration.module.js';
import { ContextModule } from '../context/context.module.js';
import { DatabaseModule } from '../db/database.module.js';
import { BrandsModule } from '../db/brands.module.js';
import { WorkspaceSettingsModule } from '../db/workspace-settings.module.js';
import { StrategyPersistenceModule } from '../strategy/strategy-persistence.module.js';
import { CaptionsController } from './captions.controller.js';
import { CaptionsRepository } from './captions.repository.js';
import { CaptionsService } from './captions.service.js';
import { PostsRepository } from './posts.repository.js';
import { PostsService } from './posts.service.js';

@Module({
  imports: [
    AiIntegrationModule,
    BrandsModule,
    BrandsServiceModule,
    ContextModule,
    DatabaseModule,
    StrategyPersistenceModule,
    WorkspaceSettingsModule,
  ],
  controllers: [CaptionsController],
  providers: [CaptionsRepository, CaptionsService, PostsRepository, PostsService],
})
export class CaptionsHttpModule {}
