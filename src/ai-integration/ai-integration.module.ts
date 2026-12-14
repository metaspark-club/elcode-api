import { Module } from '@nestjs/common';
import { DatabaseModule } from '../db/database.module.js';
import { InputSnapshotsRepository } from './input-snapshots.repository.js';
import { AiOperationsRepository } from './ai-operations.repository.js';
import { OperationDiagnosticsRepository } from './operation-diagnostics.repository.js';
import { OperationUsageRepository } from './operation-usage.repository.js';
import { OutboxRepository } from './outbox.repository.js';
import { ProposalsRepository } from './proposals.repository.js';
import { AiOperationsService } from './ai-operations.service.js';
const providers = [
  InputSnapshotsRepository,
  AiOperationsRepository,
  OperationDiagnosticsRepository,
  OperationUsageRepository,
  OutboxRepository,
  ProposalsRepository,
  AiOperationsService,
];
@Module({ imports: [DatabaseModule], providers, exports: providers })
export class AiIntegrationModule {}
