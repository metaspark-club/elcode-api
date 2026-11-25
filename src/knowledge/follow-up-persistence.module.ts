import { Module } from '@nestjs/common';
import { DatabaseModule } from '../db/database.module.js';
import { FollowUpBatchesRepository } from './follow-up-batches.repository.js';
import { FollowUpQuestionsRepository } from './follow-up-questions.repository.js';

const providers = [FollowUpBatchesRepository, FollowUpQuestionsRepository];
@Module({ imports: [DatabaseModule], providers, exports: providers })
export class FollowUpPersistenceModule {}
