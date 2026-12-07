import { Injectable } from '@nestjs/common';
import { SourceStorageProvider } from '../sources/source-storage.provider.js';
import { LINK_EXPIRY_SECONDS } from '../sources/sources.rules.js';
import { SourceFileDesignAssetResolver } from './design-asset-resolver.js';
import type { RenderAsset } from './design-asset-resolver.js';

@Injectable()
export class DesignAssetsService {
  constructor(
    private readonly assets: SourceFileDesignAssetResolver,
    private readonly storage: SourceStorageProvider,
  ) {}

  async get(brandId: string, ids: string[]) {
    const [uploads, generated] = await Promise.all([
      this.assets.uploads(brandId, ids),
      this.assets.generatedImages(brandId, ids),
    ]);
    const assetRows = new Map<string, RenderAsset>([
      ...uploads.map((row) => [row.assetId, { ...row, width: null, height: null }] as const),
      ...generated.map((row) => [row.assetId, row] as const),
    ]);
    const assets = await Promise.all(
      ids.flatMap((id) => {
        const row = assetRows.get(id);
        if (!row) return [];
        return [this.present(row)];
      }),
    );
    return { assets };
  }

  private async present({ assetId, s3Key, mimeType, width, height }: RenderAsset) {
    return {
      asset_id: assetId,
      download_url: await this.storage.downloadUrl(s3Key, mimeType),
      content_type: mimeType,
      width,
      height,
      expires_in: LINK_EXPIRY_SECONDS,
    };
  }
}
