import type { FreshnessResolvers } from '../ai-integration/freshness-checker.js';
import type { IngestionRepository } from './ingestion.repository.js';

/** `source_revision`: the current revision of an uploaded source file. */
export const ingestionFreshness = (ingestion: IngestionRepository): FreshnessResolvers => ({
  source_revision: ingestion.currentRevisionForShare.bind(ingestion),
});
