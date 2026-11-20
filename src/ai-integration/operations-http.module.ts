import { Module } from '@nestjs/common';
import { BrandsModule } from '../db/brands.module.js';
import { DatabaseModule } from '../db/database.module.js';
import { AiIntegrationModule } from './ai-integration.module.js';
import { OperationsController } from './operations.controller.js';
import { OperationsService } from './operations.service.js';

@Module({
  imports: [AiIntegrationModule, BrandsModule, DatabaseModule],
  controllers: [OperationsController],
  providers: [OperationsService],
})
export class OperationsHttpModule {}
