import { Module } from '@nestjs/common';
import { SourceStorageProvider } from './source-storage.provider.js';

/** One storage instance for every HTTP module in the app. */
@Module({ providers: [SourceStorageProvider], exports: [SourceStorageProvider] })
export class SourceStorageModule {}
