import { Module } from '@nestjs/common';
import { AiIntegrationModule } from '../ai-integration/ai-integration.module.js';
import { BrandsModule } from '../db/brands.module.js';
import { DatabaseModule } from '../db/database.module.js';
import { IngestionPersistenceModule } from '../ingestion/ingestion-persistence.module.js';
import { StrategyPersistenceModule } from '../strategy/strategy-persistence.module.js';
import { ConflictsModule } from './conflicts.module.js';
import { FollowUpGenerationService } from './follow-up-generation.service.js';
import { FollowUpPersistenceModule } from './follow-up-persistence.module.js';

@Module({
  imports: [
    AiIntegrationModule,
    BrandsModule,
    DatabaseModule,
    IngestionPersistenceModule,
    StrategyPersistenceModule,
    FollowUpPersistenceModule,
    ConflictsModule,
  ],
  providers: [FollowUpGenerationService],
  exports: [FollowUpGenerationService],
})
export class FollowUpGenerationModule {}
