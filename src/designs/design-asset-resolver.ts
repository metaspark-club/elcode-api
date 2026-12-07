import { Injectable } from '@nestjs/common';
import { and, eq, inArray } from 'drizzle-orm';
import type { Transaction } from '../db/db.js';
import { sourceFiles } from '../db/schema/sources.js';

export const DESIGN_ASSET_RESOLVER = Symbol('DESIGN_ASSET_RESOLVER');

export interface DesignAssetResolver {
  allowsAll(
    brandId: string,
    assetIds: readonly string[],
    tx: Transaction,
    extraAllowedIds?: readonly string[],
  ): Promise<boolean>;
}

const fileAssetId = /^asset_([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/;

@Injectable()
export class SourceFileDesignAssetResolver implements DesignAssetResolver {
  async allowsAll(
    brandId: string,
    assetIds: readonly string[],
    tx: Transaction,
    extraAllowedIds: readonly string[] = [],
  ) {
    const fileIds = new Set<string>();
    const extra = new Set(extraAllowedIds);
    for (const assetId of assetIds) {
      const fileId = fileAssetId.exec(assetId)?.[1];
      if (fileId) fileIds.add(fileId);
      else if (!extra.has(assetId)) return false;
    }
    if (fileIds.size === 0) return true;

    const rows = await tx
      .select({ id: sourceFiles.id })
      .from(sourceFiles)
      .where(and(eq(sourceFiles.brandId, brandId), inArray(sourceFiles.id, [...fileIds])));
    return rows.length === fileIds.size;
  }
}
