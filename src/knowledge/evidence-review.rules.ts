export const evidenceStatuses = ['proposed', 'confirmed', 'rejected'] as const;
export type EvidenceStatus = (typeof evidenceStatuses)[number];
export type EvidenceDecision = 'confirm' | 'reject' | 'reopen';
export const conditionDecisions = ['keep', 'dismiss'] as const;
export type ConditionDecision = (typeof conditionDecisions)[number];

const transitions = {
  confirm: { from: 'proposed', to: 'confirmed' },
  reject: { from: 'proposed', to: 'rejected' },
  reopen: { from: 'rejected', to: 'proposed' },
} as const;

export function evidenceTransition(status: EvidenceStatus, decision: EvidenceDecision) {
  const transition = transitions[decision];
  return status === transition.from ? transition.to : undefined;
}
