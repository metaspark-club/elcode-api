import { Module } from '@nestjs/common';
import { BrandsModule } from '../db/brands.module.js';
import { BrandsService } from './brands.service.js';

/** `BrandsService` for the brand screens and for every feature that requires its brand to exist. */
@Module({ imports: [BrandsModule], providers: [BrandsService], exports: [BrandsService] })
export class BrandsServiceModule {}
