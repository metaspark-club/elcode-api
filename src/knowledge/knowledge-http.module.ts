import { Module } from '@nestjs/common';
import { DatabaseModule } from '../db/database.module.js';
import { BrandsModule } from '../db/brands.module.js';
import { FactsController } from './facts.controller.js';
import { FactsService } from './facts.service.js';
import { FactsRepository } from './facts.repository.js';

@Module({
  imports: [DatabaseModule, BrandsModule],
  controllers: [FactsController],
  providers: [FactsService, FactsRepository],
  exports: [FactsRepository],
})
export class KnowledgeHttpModule {}
