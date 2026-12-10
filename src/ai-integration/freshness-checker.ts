import type { Transaction } from '../db/db.js';
import type { Dependency } from './input-hash.js';

export type RevisionResolver = (
  brandId: string,
  recordId: string,
  tx: Transaction,
) => Promise<number | undefined>;

/** Current-revision resolvers by record type, registered by the module that owns each type. */
export type FreshnessResolvers = Readonly<Record<string, RevisionResolver>>;

/** D-19: a result is fresh only if every pinned revision is still current. */
export class FreshnessChecker {
  private readonly resolvers = new Map<string, RevisionResolver>();

  constructor(registered: readonly FreshnessResolvers[]) {
    for (const resolvers of registered) {
      for (const [recordType, resolver] of Object.entries(resolvers)) {
        if (this.resolvers.has(recordType))
          throw new Error(`Two freshness resolvers registered for ${recordType}`);
        this.resolvers.set(recordType, resolver);
      }
    }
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
