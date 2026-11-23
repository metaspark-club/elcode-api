import { Module } from '@nestjs/common';
import { BrandsModule } from '../db/brands.module.js';
import { DatabaseModule } from '../db/database.module.js';
import { StrategyAnswersRepository } from './strategy-answers.repository.js';
import { StrategyController } from './strategy.controller.js';
import { StrategyService } from './strategy.service.js';

@Module({
  imports: [DatabaseModule, BrandsModule],
  controllers: [StrategyController],
  providers: [StrategyService, StrategyAnswersRepository],
})
export class StrategyHttpModule {}
