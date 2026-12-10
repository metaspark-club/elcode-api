import { WorkspaceSettingsModule } from '../db/workspace-settings.module.js';
import { Module } from '@nestjs/common';
import { BrandsServiceModule } from '../brands/brands-service.module.js';
import { AiIntegrationModule } from '../ai-integration/ai-integration.module.js';
import { BrandsModule } from '../db/brands.module.js';
import { DatabaseModule } from '../db/database.module.js';
import { FactsModule } from '../knowledge/facts.module.js';
import { FollowUpPersistenceModule } from '../knowledge/follow-up-persistence.module.js';
import { SourcesRepository } from '../sources/sources.repository.js';
import { StrategyAiPersistenceModule } from './strategy-ai-persistence.module.js';
import { StrategySuggestionsController } from './strategy-suggestions.controller.js';
import { StrategySuggestionsService } from './strategy-suggestions.service.js';
import { StrategyController } from './strategy.controller.js';
import { StrategyService } from './strategy.service.js';
import { StrategyPackageController } from './strategy-package.controller.js';
import { StrategyPackageService } from './strategy-package.service.js';

@Module({
  imports: [
    WorkspaceSettingsModule,
    AiIntegrationModule,
    DatabaseModule,
    BrandsModule,
    BrandsServiceModule,
    FactsModule,
    FollowUpPersistenceModule,
    StrategyAiPersistenceModule,
  ],
  controllers: [StrategyController, StrategyPackageController, StrategySuggestionsController],
  providers: [
    StrategyService,
    StrategyPackageService,
    SourcesRepository,
    StrategySuggestionsService,
  ],
})
export class StrategyHttpModule {}
