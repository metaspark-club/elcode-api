import { Module } from '@nestjs/common';
import { CaptionsRepository } from '../content/captions.repository.js';
import { DatabaseModule } from '../db/database.module.js';
import { DESIGN_ASSET_RESOLVER, SourceFileDesignAssetResolver } from './design-asset-resolver.js';
import { DesignsController } from './designs.controller.js';
import { DesignsRepository } from './designs.repository.js';
import { DesignsService } from './designs.service.js';

@Module({
  imports: [DatabaseModule],
  controllers: [DesignsController],
  providers: [
    CaptionsRepository,
    DesignsRepository,
    DesignsService,
    { provide: DESIGN_ASSET_RESOLVER, useClass: SourceFileDesignAssetResolver },
  ],
  exports: [DesignsService],
})
export class DesignsHttpModule {}
