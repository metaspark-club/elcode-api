import { WorkspaceSettingsModule } from '../db/workspace-settings.module.js';
import { Module } from '@nestjs/common';
import { BrandsServiceModule } from '../brands/brands-service.module.js';
import { BrandsModule } from '../db/brands.module.js';
import { DatabaseModule } from '../db/database.module.js';
import { FactsController } from './facts.controller.js';
import { FactsRepository } from './facts.repository.js';
import { FACTS_CLOCK, FactsService } from './facts.service.js';
import type { FactsClock } from './facts.service.js';

@Module({
  imports: [WorkspaceSettingsModule, DatabaseModule, BrandsModule, BrandsServiceModule],
  controllers: [FactsController],
  providers: [
    FactsRepository,
    FactsService,
    { provide: FACTS_CLOCK, useValue: { now: () => new Date() } satisfies FactsClock },
  ],
  exports: [FactsRepository],
})
export class FactsModule {}
