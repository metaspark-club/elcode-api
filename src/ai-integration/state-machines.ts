import { InvalidStateTransitionError } from '../common/errors/persistence.errors.js';
export const operationStates = ['queued', 'running', 'succeeded', 'failed', 'cancelled'] as const;
export const outboxStates = ['pending', 'dispatched'] as const;
export const proposalStates = ['available', 'applied', 'rejected', 'stale'] as const;
// The worker's last saved step while an operation is running (MI-006); MI-007 resumes from it.
export const operationSteps = ['submitted', 'checking', 'accepting'] as const;
export const diagnosticKinds = [
  'ai_failed',
  'invalid_output',
  'invalid_content',
  'dropped_evidence',
  'invalid_request',
] as const;
/** What a model was used for, in reported usage (D-49); the contract's `UsageKind`. */
export const usageKinds = ['text', 'vision', 'image', 'embedding'] as const;
export type OperationState = (typeof operationStates)[number];
export type OutboxState = (typeof outboxStates)[number];
export type ProposalState = (typeof proposalStates)[number];
export type OperationStep = (typeof operationSteps)[number];
export type DiagnosticKind = (typeof diagnosticKinds)[number];
export const operationTransitions: Readonly<Record<OperationState, readonly OperationState[]>> = {
  queued: ['running', 'cancelled', 'failed'],
  running: ['succeeded', 'failed', 'cancelled', 'queued'],
  succeeded: [],
  failed: [],
  cancelled: [],
};
export const outboxTransitions: Readonly<Record<OutboxState, readonly OutboxState[]>> = {
  pending: ['dispatched'],
  dispatched: [],
};
export const proposalTransitions: Readonly<Record<ProposalState, readonly ProposalState[]>> = {
  available: ['applied', 'rejected', 'stale'],
  applied: [],
  rejected: [],
  stale: [],
};
function assertTransition(
  transitions: Readonly<Record<string, readonly string[]>>,
  from: string,
  to: string,
): void {
  if (!transitions[from]?.includes(to)) throw new InvalidStateTransitionError();
}
export function assertOperationTransition(from: OperationState, to: OperationState): void {
  assertTransition(operationTransitions, from, to);
}
export function assertOutboxTransition(from: OutboxState, to: OutboxState): void {
  assertTransition(outboxTransitions, from, to);
}
export function assertProposalTransition(from: ProposalState, to: ProposalState): void {
  assertTransition(proposalTransitions, from, to);
}
