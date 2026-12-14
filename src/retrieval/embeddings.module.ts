import { Module } from '@nestjs/common';
import { AiIntegrationModule } from '../ai-integration/ai-integration.module.js';
import { DatabaseModule } from '../db/database.module.js';
import { EmbeddingsRepository } from './embeddings.repository.js';
import { EmbeddingSweep } from './embedding-sweep.js';

/** The worker's side of retrieval: embedding jobs and the saved vectors. */
@Module({
  imports: [AiIntegrationModule, DatabaseModule],
  providers: [EmbeddingsRepository, EmbeddingSweep],
  exports: [EmbeddingsRepository, EmbeddingSweep],
})
export class EmbeddingsModule {}
