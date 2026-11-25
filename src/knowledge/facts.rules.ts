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
export const factStatuses = ['unconfirmed', 'confirmed', 'retired'] as const;
export const publicUses = ['yes', 'internal', 'conditional'] as const;
export const factSources = ['user_statement', 'evidence'] as const;
export const supportLevels = ['documented', 'stated', 'aspirational'] as const;
export type FactType = (typeof factTypes)[number];
export type FactStatus = (typeof factStatuses)[number];
export type PublicUse = (typeof publicUses)[number];
export type FactSource = (typeof factSources)[number];
export type SupportLevel = (typeof supportLevels)[number];
export type FactAction = 'confirm' | 'retire' | 'restore';

export interface FactContent {
  statement: string;
  type: FactType;
  publicUse: PublicUse;
  condition: string | null;
  validFrom: string | null;
  validTo: string | null;
}
export interface FactState extends FactContent {
  factId: string;
  revision: number;
  status: FactStatus;
}

export class FactRetiredError extends Error {
  constructor() {
    super("A retired fact can't be changed. Restore it first.");
    this.name = 'FactRetiredError';
  }
}

export function validatePublicUse(publicUse: PublicUse, condition: string | null) {
  if (publicUse === 'conditional' && !condition?.trim())
    return 'Conditional public use requires a condition.';
  if (publicUse !== 'conditional' && condition !== null)
    return 'Only conditional public use takes a condition.';
}

export function validateFactDates(validFrom: string | null, validTo: string | null) {
  if (validFrom !== null && validTo !== null && validFrom > validTo)
    return 'The valid-to date must be on or after the valid-from date.';
}

export function isValidFactContent(content: FactContent): boolean {
  return (
    !validatePublicUse(content.publicUse, content.condition) &&
    !validateFactDates(content.validFrom, content.validTo)
  );
}

/** Editing the statement or type needs a new confirmation. */
export function editedStatus(
  current: Pick<FactState, 'status' | 'statement' | 'type'>,
  next: FactContent,
): FactStatus {
  if (current.status === 'retired') throw new FactRetiredError();
  return current.statement !== next.statement || current.type !== next.type
    ? 'unconfirmed'
    : current.status;
}

/**
 * The status after an action, or null when nothing changes. Confirming a confirmed fact
 * that needs re-checking is a change: it clears the flag.
 */
export function actionStatus(
  current: FactStatus,
  action: FactAction,
  needsRecheck = false,
): FactStatus | null {
  switch (action) {
    case 'confirm':
      if (current === 'retired') throw new FactRetiredError();
      return current === 'confirmed' && !needsRecheck ? null : 'confirmed';
    case 'retire':
      return current === 'retired' ? null : 'retired';
    case 'restore':
      return current === 'retired' ? 'unconfirmed' : null;
  }
}

export function utcToday(now: Date): string {
  return now.toISOString().slice(0, 10);
}

interface EligibilityInput {
  status: FactStatus;
  publicUse: PublicUse;
  statement: string;
  condition: string | null;
  validFrom: string | null;
  validTo: string | null;
  needsRecheck: boolean;
  /** The quoted source passage of a source-backed fact. */
  sourceLocator?: { quote?: string } | null;
}

/**
 * Usable in posts today: confirmed, not internal, within its inclusive UTC dates, not
 * waiting for a re-check, and with no price in its statement, condition or source quote
 * (D-23). A source-backed fact must also come
 * from the current, unarchived revision of a file marked `use_in_posts`; the repository
 * checks that and passes `sourceAllowsPosts`. The free-text condition is shown to the
 * content flow, not evaluated here.
 */
export function isFactEligible(
  fact: EligibilityInput,
  today: string,
  sourceAllowsPosts = true,
): boolean {
  return (
    sourceAllowsPosts &&
    fact.status === 'confirmed' &&
    !fact.needsRecheck &&
    fact.publicUse !== 'internal' &&
    !containsPrice(fact.statement, fact.condition, fact.sourceLocator?.quote) &&
    !validatePublicUse(fact.publicUse, fact.condition) &&
    (fact.validFrom === null || fact.validFrom <= today) &&
    (fact.validTo === null || today <= fact.validTo)
  );
}
