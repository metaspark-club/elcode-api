import type { FreshnessResolvers } from '../ai-integration/freshness-checker.js';
import type { BrandsRepository } from './brands.repository.js';

/** `brand`: the brand's own revision (D-19). */
export const brandFreshness = (brands: BrandsRepository): FreshnessResolvers => ({
  brand: brands.getRevisionForShare.bind(brands),
});
