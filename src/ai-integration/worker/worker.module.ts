import { Module } from '@nestjs/common';
import {
  CaptionFieldRewriteHandler,
  captionsHandler,
  LAYER_REWRITE_HANDLER,
} from '../../content/caption-operation.handler.js';
import { contextFreshness } from '../../context/context-freshness.js';
import { ContextRepository } from '../../context/context.repository.js';
import { brandFreshness } from '../../db/brand-freshness.js';
import { BrandsRepository } from '../../db/brands.repository.js';
import {
  CutoutOperationHandler,
  DesignAiOperationHandler,
  PosterTextOperationHandler,
  VisualDraftOperationHandler,
} from '../../designs/design-operation.handlers.js';
import { ingestionFreshness } from '../../ingestion/ingestion-freshness.js';
import { IngestionOperationHandler } from '../../ingestion/ingestion-operation.handler.js';
import { IngestionRepository } from '../../ingestion/ingestion.repository.js';
import { ConflictDetectionOperationHandler } from '../../knowledge/conflict-detection-operation.handler.js';
import { ConflictsRepository } from '../../knowledge/conflicts.repository.js';
import { FollowUpOperationHandler } from '../../knowledge/follow-up-operation.handler.js';
import { knowledgeFreshness } from '../../knowledge/knowledge-freshness.js';
import { EmbeddingOperationHandler } from '../../retrieval/embedding-operation.handler.js';
import { EmbeddingsModule } from '../../retrieval/embeddings.module.js';
import { StrategyAiOperationHandler } from '../../strategy/strategy-ai-operation.handler.js';
import { echoHandler } from './echo.handler.js';
import { OperationHandlerRegistry } from './operation-handler.js';
import type { AnyOperationHandler } from './operation-handler.js';
import type { DynamicModule } from '@nestjs/common';
import { ConfigModule } from '../../config/config.module.js';
import type { AppConfig } from '../../config/config.js';
import { ConflictsModule } from '../../knowledge/conflicts.module.js';
import { BRAND_BATCH_SETTLED, BrandBatchSettler } from '../../ingestion/brand-batch-settler.js';
import { BrandBatchSettlement } from '../../knowledge/brand-batch-settlement.js';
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
import { OperationFinishLog } from './operation-finish-log.js';
import { OperationReaper } from './operation-reaper.js';
import { OperationRecoveryRepository } from './operation-recovery.repository.js';
import { OperationRecoveryService } from './operation-recovery.service.js';
import { OperationUsageRecorder } from './operation-usage.recorder.js';

/** The handlers that need no dependencies. */
export const plainOperationHandlers: readonly AnyOperationHandler[] = [
  echoHandler,
  captionsHandler,
];

/**
 * Every handler class the registry is built from (D-45). The poster-text handler is reached through
 * the caption-field rewrite handler (`LAYER_REWRITE_HANDLER`), not registered on its own. The test
 * wiring (`test/operation-handlers.ts`) is checked against this list.
 */
export const registeredHandlerClasses = [
  CaptionFieldRewriteHandler,
  ConflictDetectionOperationHandler,
  CutoutOperationHandler,
  DesignAiOperationHandler,
  EmbeddingOperationHandler,
  FollowUpOperationHandler,
  IngestionOperationHandler,
  StrategyAiOperationHandler,
  VisualDraftOperationHandler,
] as const;

@Module({
  imports: [
    AiIntegrationModule,
    BrandsModule,
    ContextPersistenceModule,
    DatabaseModule,
    DesignsPersistenceModule,
    EmbeddingsModule,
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
    BrandBatchSettlement,
    { provide: BRAND_BATCH_SETTLED, useExisting: BrandBatchSettlement },
    ChromiumDesignRenderer,
    DesignRenderProcessor,
    DesignRenderQueue,
    FollowUpBatchSweep,
    IngestionProgressService,
    StrategyAiResultsService,
    OperationDiagnosticsRepository,
    OperationFinishLog,
    OperationJobProcessor,
    OperationQueue,
    OperationResultsService,
    OutboxDispatcher,
    OperationReaper,
    OperationRecoveryRepository,
    OperationRecoveryService,
    OperationUsageRecorder,
    SourceStorageProvider,
    SourcesRepository,
    VisualDraftResultsService,
    // Every operation handler, from the one list above (D-45). A type claimed twice stops startup.
    ...registeredHandlerClasses,
    PosterTextOperationHandler,
    { provide: LAYER_REWRITE_HANDLER, useExisting: PosterTextOperationHandler },
    {
      provide: OperationHandlerRegistry,
      useFactory: (...handlers: AnyOperationHandler[]) =>
        new OperationHandlerRegistry([...plainOperationHandlers, ...handlers]),
      inject: [...registeredHandlerClasses],
    },
    // Freshness resolvers, registered by the modules that own each record type (D-19, D-45).
    {
      provide: FreshnessChecker,
      useFactory: (
        brands: BrandsRepository,
        ingestion: IngestionRepository,
        conflicts: ConflictsRepository,
        context: ContextRepository,
      ) =>
        new FreshnessChecker([
          brandFreshness(brands),
          ingestionFreshness(ingestion),
          knowledgeFreshness(conflicts),
          contextFreshness(context),
        ]),
      inject: [BrandsRepository, IngestionRepository, ConflictsRepository, ContextRepository],
    },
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
