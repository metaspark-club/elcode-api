import { Module } from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import { ConfigModule } from '../../config/config.module.js';
import type { AppConfig } from '../../config/config.js';
import { BrandsModule } from '../../db/brands.module.js';
import { DatabaseModule } from '../../db/database.module.js';
import { LoggingModule } from '../../logging/logging.module.js';
import { AiIntegrationModule } from '../ai-integration.module.js';
import { FreshnessChecker } from '../freshness-checker.js';
import { OperationDiagnosticsRepository } from '../operation-diagnostics.repository.js';
import { AiServiceClient } from './ai-service.client.js';
import { OperationJobProcessor } from './operation-job.processor.js';
import { OperationQueue } from './operation-queue.js';
import { OperationResultsService } from './operation-results.service.js';
import { OPERATION_QUEUE, OutboxDispatcher } from './outbox-dispatcher.js';
import { OperationReaper } from './operation-reaper.js';
import { OperationRecoveryRepository } from './operation-recovery.repository.js';
import { OperationRecoveryService } from './operation-recovery.service.js';

@Module({
  imports: [AiIntegrationModule, BrandsModule, DatabaseModule],
  providers: [
    AiServiceClient,
    FreshnessChecker,
    OperationDiagnosticsRepository,
    OperationJobProcessor,
    OperationQueue,
    OperationResultsService,
    OutboxDispatcher,
    OperationReaper,
    OperationRecoveryRepository,
    OperationRecoveryService,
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
