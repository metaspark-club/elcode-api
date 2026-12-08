import type { FreshnessResolvers } from '../ai-integration/freshness-checker.js';
import type { ConflictsRepository } from './conflicts.repository.js';

/** `fact` and `evidence`: the statements conflict detection compares. */
export const knowledgeFreshness = (conflicts: ConflictsRepository): FreshnessResolvers => ({
  fact: conflicts.factRevision.bind(conflicts),
  evidence: conflicts.evidenceRevision.bind(conflicts),
});
