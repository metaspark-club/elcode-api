import { containsPrice } from './price-text.js';

export const factTypes = [
  'offer',
  'number',
  'proof',
  'policy',
  'credential',
  'partnership',
  'testimonial',
  'claim_of_belief',
  'date',
] as const;
export const factStatuses = ['draft', 'confirmed'] as const;
export const factSources = ['user_statement', 'evidence'] as const;
export const publicUses = ['yes', 'internal', 'conditional'] as const;
export const supportLevels = ['documented', 'stated', 'aspirational'] as const;
export const newFactState = { status: 'draft', publicUse: 'internal' } as const;

export type FactStatus = (typeof factStatuses)[number];
type PublicUse = (typeof publicUses)[number];

interface CandidateFact {
  statement: string;
  status: FactStatus;
  publicUse: PublicUse;
  condition: string | null;
  validFrom: string | null;
  validTo: string | null;
  needsRecheck: boolean;
}

export function validatePublicUse(publicUse: PublicUse, condition: string | null) {
  if (publicUse === 'conditional' && !condition?.trim())
    return 'Conditional public use requires a condition.';
}

export function confirmationError(publicUse: PublicUse | undefined, condition: string | null) {
  if (publicUse === undefined) return 'Choose a public-use value to confirm the fact.';
  return validatePublicUse(publicUse, condition);
}

export function validateFactDates(validFrom: string | null, validTo: string | null) {
  if (validFrom !== null && validTo !== null && validFrom > validTo)
    return 'The valid-to date must be on or after the valid-from date.';
}

/** Compare calendar dates in YYYY-MM-DD form. The content flow handles the condition text. */
export function isDateValidCandidate(fact: CandidateFact, today: string): boolean {
  return (
    fact.status === 'confirmed' &&
    !fact.needsRecheck &&
    fact.publicUse !== 'internal' &&
    !containsPrice(fact.statement, fact.condition) &&
    !validatePublicUse(fact.publicUse, fact.condition) &&
    (fact.validFrom === null || fact.validFrom <= today) &&
    (fact.validTo === null || fact.validTo >= today)
  );
}
