import { Module } from '@nestjs/common';
import { ContextPersistenceModule } from '../context/context-persistence.module.js';
import { CaptionsRepository } from '../content/captions.repository.js';
import { DatabaseModule } from '../db/database.module.js';
import { SourceStorageModule } from '../sources/source-storage.module.js';
import { DESIGN_ASSET_RESOLVER, SourceFileDesignAssetResolver } from './design-asset-resolver.js';
import { DesignRunsRepository } from './design-runs.repository.js';
import { DesignRendersRepository } from './design-renders.repository.js';
import { DesignsRepository } from './designs.repository.js';
import { DesignsService } from './designs.service.js';
import { GeneratedAssetsRepository } from './generated-assets.repository.js';

const providers = [
  CaptionsRepository,
  DesignRendersRepository,
  DesignRunsRepository,
  DesignsRepository,
  DesignsService,
  GeneratedAssetsRepository,
  SourceFileDesignAssetResolver,
];

@Module({
  imports: [DatabaseModule, ContextPersistenceModule, SourceStorageModule],
  providers: [
    ...providers,
    { provide: DESIGN_ASSET_RESOLVER, useExisting: SourceFileDesignAssetResolver },
  ],
  exports: providers,
})
export class DesignsPersistenceModule {}
