import type { FreshnessResolvers } from '../ai-integration/freshness-checker.js';
import type { ContextRepository } from './context.repository.js';

/** The records a content snapshot pins: package, brief, caption and design revisions. */
export const contextFreshness = (context: ContextRepository): FreshnessResolvers => ({
  package_version: context.packageVersionForShare.bind(context),
  brief_revision: context.briefRevisionForShare.bind(context),
  caption_revision: context.captionRevisionForShare.bind(context),
  design_revision: context.designRevisionForShare.bind(context),
});
