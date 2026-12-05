import { Module } from '@nestjs/common';
import { DatabaseModule } from '../db/database.module.js';
import { ContextRepository } from './context.repository.js';

@Module({ imports: [DatabaseModule], providers: [ContextRepository], exports: [ContextRepository] })
export class ContextPersistenceModule {}
