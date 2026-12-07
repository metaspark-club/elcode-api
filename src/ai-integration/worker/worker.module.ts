import { Module } from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import { ConfigModule } from '../../config/config.module.js';
import type { AppConfig } from '../../config/config.js';
import { ConflictsModule } from '../../knowledge/conflicts.module.js';
import { BrandBatchSettler } from '../../ingestion/brand-batch-settler.js';
import { BrandBatchesRepository } from '../../ingestion/brand-batches.repository.js';
import { BrandsModule } from '../../db/brands.module.js';
import { DatabaseModule } from '../../db/database.module.js';
import { DesignsPersistenceModule } from '../../designs/designs-persistence.module.js';
import { VisualDraftResultsService } from '../../designs/visual-draft-results.service.js';
import { IngestionPersistenceModule } from '../../ingestion/ingestion-persistence.module.js';
import { IngestionProgressService } from '../../ingestion/ingestion-progress.service.js';
import { FollowUpBatchSweep } from '../../knowledge/follow-up-batch-sweep.js';
import { FollowUpGenerationModule } from '../../knowledge/follow-up-generation.module.js';
import { FollowUpPersistenceModule } from '../../knowledge/follow-up-persistence.module.js';
import { LoggingModule } from '../../logging/logging.module.js';
import { AbandonedUploadCleanup } from '../../sources/abandoned-upload-cleanup.js';
import { SourceStorageProvider } from '../../sources/source-storage.provider.js';
import { SourcesRepository } from '../../sources/sources.repository.js';
import { StrategyAiPersistenceModule } from '../../strategy/strategy-ai-persistence.module.js';
import { StrategyAiResultsService } from '../../strategy/strategy-ai-results.service.js';
import { ContextPersistenceModule } from '../../context/context-persistence.module.js';
import { AiIntegrationModule } from '../ai-integration.module.js';
import { FreshnessChecker } from '../freshness-checker.js';
import { OperationDiagnosticsRepository } from '../operation-diagnostics.repository.js';
import { AiServiceClient } from './ai-service.client.js';
import { DesignRenderProcessor } from './design-render.processor.js';
import { DesignRenderQueue } from './design-render.queue.js';
import {
  ChromiumDesignRenderer,
  DESIGN_RENDERER,
  launchChromium,
  RENDER_BROWSER,
} from './design-renderer.js';
import { OperationJobProcessor } from './operation-job.processor.js';
import { OperationQueue } from './operation-queue.js';
import { OperationResultsService } from './operation-results.service.js';
import { OPERATION_QUEUE, OutboxDispatcher } from './outbox-dispatcher.js';
import { OperationReaper } from './operation-reaper.js';
import { OperationRecoveryRepository } from './operation-recovery.repository.js';
import { OperationRecoveryService } from './operation-recovery.service.js';

@Module({
  imports: [
    AiIntegrationModule,
    BrandsModule,
    ContextPersistenceModule,
    DatabaseModule,
    DesignsPersistenceModule,
    IngestionPersistenceModule,
    ConflictsModule,
    FollowUpGenerationModule,
    FollowUpPersistenceModule,
    StrategyAiPersistenceModule,
  ],
  providers: [
    AbandonedUploadCleanup,
    AiServiceClient,
    BrandBatchesRepository,
    BrandBatchSettler,
    ChromiumDesignRenderer,
    DesignRenderProcessor,
    DesignRenderQueue,
    FreshnessChecker,
    FollowUpBatchSweep,
    IngestionProgressService,
    StrategyAiResultsService,
    OperationDiagnosticsRepository,
    OperationJobProcessor,
    OperationQueue,
    OperationResultsService,
    OutboxDispatcher,
    OperationReaper,
    OperationRecoveryRepository,
    OperationRecoveryService,
    SourceStorageProvider,
    SourcesRepository,
    VisualDraftResultsService,
    { provide: DESIGN_RENDERER, useExisting: ChromiumDesignRenderer },
    { provide: RENDER_BROWSER, useValue: launchChromium },
    { provide: OPERATION_QUEUE, useExisting: OperationQueue },
  ],
})
export class WorkerModule {
  static register(config: AppConfig): DynamicModule {
    return {
      module: WorkerModule,
      imports: [ConfigModule.register(config), LoggingModule.register()],
    };
  }
}
