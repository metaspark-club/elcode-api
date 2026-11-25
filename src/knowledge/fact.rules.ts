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
export const factSources = ['user_statement'] as const;
export type FactType = (typeof factTypes)[number];
export type FactStatus = (typeof factStatuses)[number];
export type PublicUse = (typeof publicUses)[number];
export type FactSource = (typeof factSources)[number];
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
export function isValidFactContent(content: FactContent): boolean {
  return (
    (content.publicUse === 'conditional') === (content.condition !== null) &&
    (content.validFrom === null || content.validTo === null || content.validFrom <= content.validTo)
  );
}
export function editedStatus(current: FactState, next: FactContent): FactStatus {
  if (current.status === 'retired') throw new FactRetiredError();
  return current.statement !== next.statement || current.type !== next.type
    ? 'unconfirmed'
    : current.status;
}
export function actionStatus(current: FactStatus, action: FactAction): FactStatus | null {
  switch (action) {
    case 'confirm':
      if (current === 'retired') throw new FactRetiredError();
      return current === 'confirmed' ? null : 'confirmed';
    case 'retire':
      return current === 'retired' ? null : 'retired';
    case 'restore':
      return current === 'retired' ? 'unconfirmed' : null;
  }
}
export function utcToday(now: Date): string {
  return now.toISOString().slice(0, 10);
}
export function isFactEligible(
  fact: Pick<FactState, 'status' | 'publicUse' | 'validFrom' | 'validTo'>,
  today: string,
): boolean {
  return (
    fact.status === 'confirmed' &&
    fact.publicUse !== 'internal' &&
    (fact.validFrom === null || fact.validFrom <= today) &&
    (fact.validTo === null || today <= fact.validTo)
  );
}
