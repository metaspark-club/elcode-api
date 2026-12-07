import { Module } from '@nestjs/common';
import { AiIntegrationModule } from '../ai-integration/ai-integration.module.js';
import { PostsRepository } from '../content/posts.repository.js';
import { ContextModule } from '../context/context.module.js';
import { DatabaseModule } from '../db/database.module.js';
import { SourceStorageProvider } from '../sources/source-storage.provider.js';
import { DesignAssetsService } from './design-assets.service.js';
import { DesignGenerationService } from './design-generation.service.js';
import { DesignsPersistenceModule } from './designs-persistence.module.js';
import { DesignAssetsController, DesignsController } from './designs.controller.js';

@Module({
  imports: [AiIntegrationModule, ContextModule, DatabaseModule, DesignsPersistenceModule],
  controllers: [DesignAssetsController, DesignsController],
  providers: [DesignAssetsService, DesignGenerationService, PostsRepository, SourceStorageProvider],
})
export class DesignsHttpModule {}
