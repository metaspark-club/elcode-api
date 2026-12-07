import { Injectable } from '@nestjs/common';
import { ContextRepository } from '../context/context.repository.js';
import { BrandsRepository } from '../db/brands.repository.js';
import type { Transaction } from '../db/db.js';
import { IngestionRepository } from '../ingestion/ingestion.repository.js';
import { ConflictsRepository } from '../knowledge/conflicts.repository.js';
import type { Dependency } from './input-hash.js';

type RevisionResolver = (
  brandId: string,
  recordId: string,
  tx: Transaction,
) => Promise<number | undefined>;

@Injectable()
export class FreshnessChecker {
  private readonly resolvers: ReadonlyMap<string, RevisionResolver>;

  constructor(
    brands: BrandsRepository,
    ingestion: IngestionRepository,
    conflicts: ConflictsRepository,
    context: ContextRepository,
  ) {
    this.resolvers = new Map([
      ['brand', brands.getRevisionForShare.bind(brands)],
      ['source_revision', ingestion.currentRevisionForShare.bind(ingestion)],
      ['fact', conflicts.factRevision.bind(conflicts)],
      ['evidence', conflicts.evidenceRevision.bind(conflicts)],
      ['package_version', context.packageVersionForShare.bind(context)],
      ['brief_revision', context.briefRevisionForShare.bind(context)],
      ['caption_revision', context.captionRevisionForShare.bind(context)],
      ['design_revision', context.designRevisionForShare.bind(context)],
    ]);
  }

  async isFresh(brandId: string, dependencies: readonly Dependency[], tx: Transaction) {
    let fresh = true;
    for (const { record_type, record_id, revision } of dependencies) {
      const resolver = this.resolvers.get(record_type);
      if (!resolver || (await resolver(brandId, record_id, tx)) !== revision) fresh = false;
    }
    return fresh;
  }
}
