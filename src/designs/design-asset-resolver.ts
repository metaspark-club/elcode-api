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

function generatedMime(key: string) {
  if (/\.jpe?g$/i.test(key)) return 'image/jpeg';
  if (/\.webp$/i.test(key)) return 'image/webp';
  return 'image/png';
}

export interface RenderAsset {
  assetId: string;
  s3Key: string;
  mimeType: string;
  width: number | null;
  height: number | null;
}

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

  async allowsFilesForPosts(
    brandId: string,
    assetIds: readonly string[],
    db: DbExecutor,
    lockFiles = true,
  ) {
    const ids = fileIds(assetIds);
    if (ids.length !== new Set(assetIds).size) return false;
    if (ids.length === 0) return true;
    if (lockFiles && (await this.lockFiles(brandId, ids, db)).length !== ids.length) return false;
    const rows = await this.context.currentFileRevisions(brandId, ids, db);
    return rows.length === ids.length && rows.every((row) => isEligibleForPosts(row, row.usage));
  }

  async eligiblePhoto(brandId: string, assetId: string, db: DbExecutor, lockFile = true) {
    const ids = fileIds([assetId]);
    if (ids.length === 0) return undefined;
    if (lockFile && (await this.lockFiles(brandId, ids, db)).length !== 1) return undefined;
    const [row] = await this.context.currentFileRevisions(brandId, ids, db);
    if (row?.kind === 'photo' && row.s3Key && isEligibleForPosts(row, row.usage))
      return { revisionId: row.revisionId, revision: row.revision };
  }

  private lockFiles(brandId: string, ids: string[], db: DbExecutor) {
    // Source updates take the owning file lock before changing the current revision or consent.
    return db
      .select({ id: sourceFiles.id })
      .from(sourceFiles)
      .where(and(eq(sourceFiles.brandId, brandId), inArray(sourceFiles.id, ids)))
      .orderBy(sourceFiles.id)
      .for('share');
  }

  generated(brandId: string, ids: readonly string[], db: DbExecutor = this.db) {
    if (ids.length === 0) return Promise.resolve([]);
    return db
      .select()
      .from(generatedAssets)
      .where(and(eq(generatedAssets.brandId, brandId), inArray(generatedAssets.assetId, ids)));
  }

  async generatedImages(brandId: string, ids: readonly string[], db: DbExecutor = this.db) {
    const rows = await this.generated(brandId, ids, db);
    return rows.map((row) => ({ ...row, mimeType: generatedMime(row.s3Key) }));
  }

  assetsForRender(brandId: string, ids: readonly string[]): Promise<RenderAsset[]> {
    return this.db.transaction(
      async (tx) => {
        const files = await this.context.currentFileRevisions(brandId, fileIds(ids), tx);
        const uploads = files.flatMap((row) =>
          row.s3Key && row.mimeType && isEligibleForPosts(row, row.usage)
            ? [
                {
                  assetId: assetId(row.fileId),
                  s3Key: row.s3Key,
                  mimeType: row.mimeType,
                  width: null,
                  height: null,
                },
              ]
            : [],
        );
        const generated = await this.generatedImages(
          brandId,
          ids.filter((id) => !fileAssetId.test(id)),
          tx,
        );
        return [...uploads, ...generated];
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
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
