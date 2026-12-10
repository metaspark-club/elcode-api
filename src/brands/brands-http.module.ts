import { Module } from '@nestjs/common';
import { BrandsController } from './brands.controller.js';
import { BrandsServiceModule } from './brands-service.module.js';

@Module({
  imports: [BrandsServiceModule],
  controllers: [BrandsController],
})
export class BrandsHttpModule {}
