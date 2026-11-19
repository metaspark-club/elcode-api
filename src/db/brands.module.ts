import { Module } from '@nestjs/common';
import { DatabaseModule } from './database.module.js';
import { BrandsRepository } from './brands.repository.js';

@Module({ imports: [DatabaseModule], providers: [BrandsRepository], exports: [BrandsRepository] })
export class BrandsModule {}
