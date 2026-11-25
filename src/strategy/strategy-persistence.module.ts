import { Module } from '@nestjs/common';
import { DatabaseModule } from '../db/database.module.js';
import { StrategyAnswersRepository } from './strategy-answers.repository.js';
import { StrategyPackageRepository } from './strategy-package.repository.js';

const providers = [StrategyAnswersRepository, StrategyPackageRepository];
@Module({ imports: [DatabaseModule], providers, exports: providers })
export class StrategyPersistenceModule {}
