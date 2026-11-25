import type { AiOperationsService } from '../src/ai-integration/ai-operations.service.js';
import type { AppConfig } from '../src/config/config.js';
import { BrandsRepository } from '../src/db/brands.repository.js';
import type { Db } from '../src/db/db.js';
import type { IngestionRepository } from '../src/ingestion/ingestion.repository.js';
import { ConflictsRepository } from '../src/knowledge/conflicts.repository.js';
import { FollowUpBatchesRepository } from '../src/knowledge/follow-up-batches.repository.js';
import { FollowUpGenerationService } from '../src/knowledge/follow-up-generation.service.js';
import { FollowUpQuestionsRepository } from '../src/knowledge/follow-up-questions.repository.js';
import { StrategyAnswersRepository } from '../src/strategy/strategy-answers.repository.js';
import { StrategyPackageRepository } from '../src/strategy/strategy-package.repository.js';

export function followUpGeneration(
  db: Db,
  config: AppConfig,
  creator: AiOperationsService,
  jobs: IngestionRepository,
) {
  return new FollowUpGenerationService(
    db,
    config,
    new BrandsRepository(db),
    new StrategyAnswersRepository(db),
    new StrategyPackageRepository(db),
    new FollowUpQuestionsRepository(db),
    creator,
    new FollowUpBatchesRepository(db),
    jobs,
    new ConflictsRepository(db),
  );
}
