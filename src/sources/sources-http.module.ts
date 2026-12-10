import { WorkspaceSettingsModule } from '../db/workspace-settings.module.js';
import { Module } from '@nestjs/common';
import { BrandsServiceModule } from '../brands/brands-service.module.js';
import { BrandsModule } from '../db/brands.module.js';
import { DatabaseModule } from '../db/database.module.js';
import { AiIntegrationModule } from '../ai-integration/ai-integration.module.js';
import { IngestionPersistenceModule } from '../ingestion/ingestion-persistence.module.js';
import { IngestionService } from '../ingestion/ingestion.service.js';
import { EvidenceReviewController } from '../knowledge/evidence-review.controller.js';
import { EvidenceReviewService } from '../knowledge/evidence-review.service.js';
import { FactsModule } from '../knowledge/facts.module.js';
import { StrategyPackageRepository } from '../strategy/strategy-package.repository.js';
import { SourceStorageModule } from './source-storage.module.js';
import { SourcesController } from './sources.controller.js';
import { SourcesRepository } from './sources.repository.js';
import { SourcesService } from './sources.service.js';

@Module({
  imports: [
    WorkspaceSettingsModule,
    DatabaseModule,
    BrandsModule,
    BrandsServiceModule,
    AiIntegrationModule,
    IngestionPersistenceModule,
    FactsModule,
    SourceStorageModule,
  ],
  controllers: [SourcesController, EvidenceReviewController],
  providers: [
    SourcesService,
    SourcesRepository,
    IngestionService,
    EvidenceReviewService,
    StrategyPackageRepository,
  ],
})
export class SourcesHttpModule {}
