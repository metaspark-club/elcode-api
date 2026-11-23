import { Module } from '@nestjs/common';
import { BrandsModule } from '../db/brands.module.js';
import { BrandsController } from './brands.controller.js';
import { BrandsService } from './brands.service.js';

@Module({
  imports: [BrandsModule],
  controllers: [BrandsController],
  providers: [BrandsService],
})
export class BrandsHttpModule {}
