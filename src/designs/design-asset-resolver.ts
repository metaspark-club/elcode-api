import { Inject, Injectable } from '@nestjs/common';
import { and, eq, inArray } from 'drizzle-orm';
import { ContextRepository } from '../context/context.repository.js';
import { assetId } from '../context/context-snapshot.rules.js';
import { DATABASE } from '../db/db.js';
import type { Db, DbExecutor, Transaction } from '../db/db.js';
import { generatedAssets } from '../db/schema/designs.js';
import { sourceFiles } from '../db/schema/sources.js';
import { isEligibleForPosts } from '../sources/source-usage.rules.js';

export const DESIGN_ASSET_RESOLVER = Symbol('DESIGN_ASSET_RESOLVER');

export interface DesignAssetResolver {
  allowsAll(brandId: string, assetIds: readonly string[], tx: Transaction): Promise<boolean>;
}

export const fileAssetId = /^asset_([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/;
const fileIds = (ids: readonly string[]) => [
  ...new Set(ids.flatMap((id) => fileAssetId.exec(id)?.[1] ?? [])),
];

@Injectable()
export class SourceFileDesignAssetResolver implements DesignAssetResolver {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    private readonly context: ContextRepository,
  ) {}

  async allowsAll(brandId: string, assetIds: readonly string[], tx: Transaction) {
    const files = fileIds(assetIds);
    const generated = assetIds.filter((id) => !fileAssetId.test(id));
    if (files.length > 0) {
      const rows = await tx
        .select({ id: sourceFiles.id })
        .from(sourceFiles)
        .where(and(eq(sourceFiles.brandId, brandId), inArray(sourceFiles.id, files)));
      if (rows.length !== files.length) return false;
    }
    return (await this.generated(brandId, generated, tx)).length === new Set(generated).size;
  }

  async allowsFilesForPosts(brandId: string, assetIds: readonly string[], tx: Transaction) {
    const ids = fileIds(assetIds);
    if (ids.length !== new Set(assetIds).size) return false;
    if (ids.length === 0) return true;
    // Source updates take the owning file lock before changing the current revision or consent.
    const files = await tx
      .select({ id: sourceFiles.id })
      .from(sourceFiles)
      .where(and(eq(sourceFiles.brandId, brandId), inArray(sourceFiles.id, ids)))
      .orderBy(sourceFiles.id)
      .for('share');
    if (files.length !== ids.length) return false;
    const rows = await this.context.currentFileRevisions(brandId, ids, tx);
    return rows.length === ids.length && rows.every((row) => isEligibleForPosts(row, row.usage));
  }

  generated(brandId: string, ids: readonly string[], db: DbExecutor = this.db) {
    if (ids.length === 0) return Promise.resolve([]);
    return db
      .select()
      .from(generatedAssets)
      .where(and(eq(generatedAssets.brandId, brandId), inArray(generatedAssets.assetId, ids)));
  }

  async uploads(brandId: string, ids: readonly string[]) {
    const rows = await this.context.currentFileRevisions(brandId, fileIds(ids), this.db);
    return rows.flatMap(({ fileId, processingState, s3Key, mimeType }) =>
      processingState === 'stored' && s3Key && mimeType
        ? [{ assetId: assetId(fileId), s3Key, mimeType }]
        : [],
    );
  }
}
