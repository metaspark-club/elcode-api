import { Module } from '@nestjs/common';
import { ContextPersistenceModule } from '../context/context-persistence.module.js';
import { DatabaseModule } from '../db/database.module.js';
import { WorkspaceSettingsModule } from '../db/workspace-settings.module.js';
import { FactsModule } from '../knowledge/facts.module.js';
import { ELIGIBILITY_CLOCK, KnowledgeEligibility } from './knowledge-eligibility.service.js';
import type { EligibilityClock } from './knowledge-eligibility.service.js';
import { RetrievalRepository } from './retrieval.repository.js';
import { RetrievalService } from './retrieval.service.js';

/** What posts may use, and what best matches a brief among it. */
@Module({
  imports: [ContextPersistenceModule, DatabaseModule, FactsModule, WorkspaceSettingsModule],
  providers: [
    KnowledgeEligibility,
    RetrievalRepository,
    RetrievalService,
    { provide: ELIGIBILITY_CLOCK, useValue: { now: () => new Date() } satisfies EligibilityClock },
  ],
  exports: [KnowledgeEligibility, RetrievalService],
})
export class RetrievalModule {}
