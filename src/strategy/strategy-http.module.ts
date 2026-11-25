import { Module } from '@nestjs/common';
import { KnowledgeHttpModule } from '../knowledge/knowledge-http.module.js';
import { BrandsModule } from '../db/brands.module.js';
import { DatabaseModule } from '../db/database.module.js';
import { StrategyAnswersRepository } from './strategy-answers.repository.js';
import { StrategyController } from './strategy.controller.js';
import { StrategyService } from './strategy.service.js';
import { StrategyPackageController } from './strategy-package.controller.js';
import { StrategyPackageService } from './strategy-package.service.js';
import { StrategyPackageRepository } from './strategy-package.repository.js';

@Module({
  imports: [DatabaseModule, BrandsModule, KnowledgeHttpModule],
  controllers: [StrategyController, StrategyPackageController],
  providers: [
    StrategyService,
    StrategyAnswersRepository,
    StrategyPackageService,
    StrategyPackageRepository,
  ],
})
export class StrategyHttpModule {}
