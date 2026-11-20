import { Injectable } from '@nestjs/common';
import { BrandsRepository } from '../db/brands.repository.js';
import type { Transaction } from '../db/db.js';
import type { Dependency } from './input-hash.js';

type RevisionResolver = (
  brandId: string,
  recordId: string,
  tx: Transaction,
) => Promise<number | undefined>;

@Injectable()
export class FreshnessChecker {
  private readonly resolvers: ReadonlyMap<string, RevisionResolver>;

  constructor(brands: BrandsRepository) {
    this.resolvers = new Map([['brand', brands.getRevisionForShare.bind(brands)]]);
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
