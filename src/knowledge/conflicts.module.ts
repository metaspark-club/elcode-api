import { Module } from '@nestjs/common';
import { AiIntegrationModule } from '../ai-integration/ai-integration.module.js';
import { BrandsModule } from '../db/brands.module.js';
import { DatabaseModule } from '../db/database.module.js';
import { ConflictsController } from './conflicts.controller.js';
import { ConflictsRepository } from './conflicts.repository.js';
import { ConflictsService } from './conflicts.service.js';

@Module({
  imports: [DatabaseModule, BrandsModule, AiIntegrationModule],
  providers: [ConflictsService, ConflictsRepository],
  exports: [ConflictsService, ConflictsRepository],
})
export class ConflictsModule {}

@Module({ imports: [ConflictsModule], controllers: [ConflictsController] })
export class ConflictsHttpModule {}
