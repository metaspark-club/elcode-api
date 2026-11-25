import { Module } from '@nestjs/common';
import { BrandsModule } from '../db/brands.module.js';
import { DatabaseModule } from '../db/database.module.js';
import { IngestionPersistenceModule } from '../ingestion/ingestion-persistence.module.js';
import { SourcesRepository } from '../sources/sources.repository.js';
import { StrategyAiPersistenceModule } from '../strategy/strategy-ai-persistence.module.js';
import { DashboardNextActionService } from './dashboard-next-action.service.js';
import { FollowUpGenerationModule } from './follow-up-generation.module.js';
import { FollowUpPersistenceModule } from './follow-up-persistence.module.js';
import { FollowUpQuestionsService } from './follow-up-questions.service.js';
import { FollowUpController } from './follow-up.controller.js';

@Module({
  imports: [
    BrandsModule,
    DatabaseModule,
    IngestionPersistenceModule,
    StrategyAiPersistenceModule,
    FollowUpPersistenceModule,
    FollowUpGenerationModule,
  ],
  providers: [SourcesRepository, FollowUpQuestionsService, DashboardNextActionService],
  controllers: [FollowUpController],
})
export class FollowUpHttpModule {}
