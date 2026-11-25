import { Module } from '@nestjs/common';
import { DatabaseModule } from '../db/database.module.js';
import { IngestionRepository } from './ingestion.repository.js';

@Module({
  imports: [DatabaseModule],
  providers: [IngestionRepository],
  exports: [IngestionRepository],
})
export class IngestionPersistenceModule {}
