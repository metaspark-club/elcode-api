import { Injectable } from '@nestjs/common';
import { generatedAssets } from '../db/schema/designs.js';
import type { Transaction } from '../db/db.js';
import { SourceFileDesignAssetResolver } from './design-asset-resolver.js';

type NewAsset = typeof generatedAssets.$inferInsert;

class AssetRegistrationConflict extends Error {}

@Injectable()
export class GeneratedAssetsRepository {
  constructor(private readonly resolver: SourceFileDesignAssetResolver) {}

  async register(brandId: string, rows: NewAsset[], tx: Transaction) {
    if (rows.length === 0) return true;
    try {
      await tx.transaction(async (savepoint) => {
        // Concurrent runs can return the same cut-outs. Acquire their keys in the same order.
        const ordered = rows.toSorted((a, b) => a.assetId.localeCompare(b.assetId));
        await savepoint.insert(generatedAssets).values(ordered).onConflictDoNothing();
        const registered = new Map(
          (
            await this.resolver.generated(
              brandId,
              rows.map((row) => row.assetId),
              savepoint,
            )
          ).map((row) => [row.assetId, row]),
        );
        // A deterministic cut-out can be returned by multiple runs with the same metadata.
        for (const row of rows) {
          const current = registered.get(row.assetId);
          if (
            current?.s3Key !== row.s3Key ||
            current.width !== row.width ||
            current.height !== row.height ||
            current.model !== row.model ||
            current.modelVersion !== row.modelVersion ||
            current.seed !== row.seed
          )
            throw new AssetRegistrationConflict();
        }
      });
      return true;
    } catch (error) {
      if (!(error instanceof AssetRegistrationConflict)) throw error;
      return false;
    }
  }
}
