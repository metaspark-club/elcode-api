import { WorkspaceSettingsModule } from '../db/workspace-settings.module.js';
import { Module } from '@nestjs/common';
import { AiIntegrationModule } from '../ai-integration/ai-integration.module.js';
import { DatabaseModule } from '../db/database.module.js';
import { StrategyAiRepository } from './strategy-ai.repository.js';
import { StrategyAnalysisScheduler } from './strategy-analysis-scheduler.js';
import { StrategyEvidenceRepository } from './strategy-evidence.repository.js';

import { StrategyPersistenceModule } from './strategy-persistence.module.js';

const providers = [StrategyAiRepository, StrategyEvidenceRepository, StrategyAnalysisScheduler];
@Module({
  imports: [
    WorkspaceSettingsModule,
    DatabaseModule,
    AiIntegrationModule,
    StrategyPersistenceModule,
  ],
  providers,
  exports: [...providers, StrategyPersistenceModule],
})
export class StrategyAiPersistenceModule {}
