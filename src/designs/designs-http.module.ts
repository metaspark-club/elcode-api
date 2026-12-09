import { Module } from '@nestjs/common';
import { BrandsServiceModule } from '../brands/brands-service.module.js';
import { AiIntegrationModule } from '../ai-integration/ai-integration.module.js';
import { PostsRepository } from '../content/posts.repository.js';
import { ContextModule } from '../context/context.module.js';
import { BrandsRepository } from '../db/brands.repository.js';
import { DatabaseModule } from '../db/database.module.js';
import { SourceStorageModule } from '../sources/source-storage.module.js';
import { DesignAssetsService } from './design-assets.service.js';
import { DesignAiService } from './design-ai.service.js';
import { DesignGenerationService } from './design-generation.service.js';
import { DesignsPersistenceModule } from './designs-persistence.module.js';
import { DesignAssetsController, DesignsController } from './designs.controller.js';
import { FinalApprovalController } from './final-approval.controller.js';
import { FinalApprovalRepository } from './final-approval.repository.js';
import { FinalApprovalService } from './final-approval.service.js';
import { LibraryController } from './library.controller.js';
import { LibraryRepository } from './library.repository.js';
import { LibraryService } from './library.service.js';

@Module({
  imports: [
    AiIntegrationModule,
    BrandsServiceModule,
    ContextModule,
    DatabaseModule,
    DesignsPersistenceModule,
    SourceStorageModule,
  ],
  controllers: [
    DesignAssetsController,
    DesignsController,
    FinalApprovalController,
    LibraryController,
  ],
  providers: [
    BrandsRepository,
    DesignAssetsService,
    DesignAiService,
    DesignGenerationService,
    FinalApprovalRepository,
    FinalApprovalService,
    LibraryRepository,
    LibraryService,
    PostsRepository,
  ],
})
export class DesignsHttpModule {}
