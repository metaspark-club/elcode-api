import type { DesignDocument, DesignLayerImage, DesignLayerText } from '@elcode-org/contracts';
import { CaptionsRepository } from '../src/content/captions.repository.js';
import { ContextRepository } from '../src/context/context.repository.js';
import type { Db } from '../src/db/db.js';
import { SourceFileDesignAssetResolver } from '../src/designs/design-asset-resolver.js';
import { DesignRunsRepository } from '../src/designs/design-runs.repository.js';
import { DesignRendersRepository } from '../src/designs/design-renders.repository.js';
import { DesignsRepository } from '../src/designs/designs.repository.js';
import { DesignsService } from '../src/designs/designs.service.js';
import { GeneratedAssetsRepository } from '../src/designs/generated-assets.repository.js';
import { VisualDraftResultsService } from '../src/designs/visual-draft-results.service.js';
import { SourceStorageProvider } from '../src/sources/source-storage.provider.js';
import { parseConfig } from '../src/config/config.js';
import { validEnv } from './fixtures.js';

export function visualDraftResults(db: Db) {
  const captions = new CaptionsRepository(db);
  const assets = new SourceFileDesignAssetResolver(db, new ContextRepository(db));
  const designs = new DesignsRepository(db);
  return new VisualDraftResultsService(
    new DesignRunsRepository(db),
    captions,
    assets,
    new GeneratedAssetsRepository(assets),
    designs,
    new DesignsService(
      db,
      designs,
      captions,
      assets,
      new DesignRendersRepository(db),
      new SourceStorageProvider(parseConfig(validEnv)),
    ),
  );
}

export const designPostId = '019a8f00-0000-7000-8000-000000000002';
export const designPhotoId = 'asset_019a8f00-0000-7000-8000-000000000003';

const layer = {
  bbox: { x: 0, y: 0, w: 1080, h: 1350 },
  last_changed_by: 'user',
  provenance: { node: 'user', model: 'deterministic', seed: null, prompt: null, bundle_version: 1 },
} as const;

export function designBackground(assetId: string): DesignLayerImage {
  return {
    ...layer,
    id: 'background',
    type: 'image',
    role: 'background',
    props: { asset_id: assetId, fit: 'cover', opacity: 1 },
  };
}

export function designText(): DesignLayerText {
  return {
    ...layer,
    id: 'headline',
    type: 'text',
    role: 'headline',
    props: {
      text: 'Book a trial today',
      lines: ['Book a trial', 'today'],
      font_family: 'Inter',
      font_weight: 600,
      font_size: 48,
      colour: '#101010',
      align: 'left',
      opacity: 1,
    },
  };
}

export function designDocument(
  postId = designPostId,
  layers: DesignDocument['layers'] = [designBackground(designPhotoId), designText()],
): DesignDocument {
  return {
    schema_version: 2,
    post_id: postId,
    version: 1,
    language: 'en',
    canvas: { w: 1080, h: 1350, format: 'instagram_static_4_5', template: 'trial' },
    tokens_ref: 'pkg_1',
    layers,
  };
}
