import type {
  ContentClaimUsed,
  ContentGenerateCaptionsInput,
  ContentGenerateCaptionsOutput,
  ContentGenerateCaptionsPassingClaim,
  ContentRewriteCaptionFieldInput,
  ContentRewriteCaptionFieldOutput,
  ContextSnapshot,
  ValidationIssue,
} from '@elcode-org/contracts';

export const generateCaptions = 'content.generate_captions';

const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
const records = (value: unknown) => (Array.isArray(value) ? value.map(record) : []);
const unique = (ids: string[]) => [...new Set(ids)];
// The readers below take outputs that passed their operation schema (D-47).
const claimFacts = (claims: readonly ContentClaimUsed[]) =>
  claims.flatMap(({ fact_id }) => (typeof fact_id === 'string' ? [fact_id] : []));
const auditFacts = (claims: readonly ContentGenerateCaptionsPassingClaim[] = []) =>
  claims.flatMap((claim) =>
    'fact_id' in claim && typeof claim.fact_id === 'string' ? [claim.fact_id] : [],
  );
const sentFacts = ({ snapshot }: { snapshot: ContextSnapshot }) =>
  new Set(snapshot.fact_ledger.map(({ fact_id }) => fact_id));

/** The request as sent: the embedded snapshot takes the ID of the stored input snapshot. */
export function withSnapshotId(input: unknown, snapshotId: string) {
  const body = record(input);
  return { ...body, snapshot: { ...record(body.snapshot), snapshot_id: snapshotId } };
}

/** A caption may only cite facts that were sent to the service, in its claims or its audit. */
export function checkCaptionOutput(
  input: ContentGenerateCaptionsInput,
  output: ContentGenerateCaptionsOutput,
): ValidationIssue | undefined {
  // A clarifying question or a request for input proposes no captions.
  if (!('candidates' in output)) return undefined;
  const sent = sentFacts(input);
  const unsent = (ids: string[]) => ids.some((id) => !sent.has(id));
  const { candidates, audits, scores, recommended } = output;
  if (unsent(candidates.flatMap((candidate) => claimFacts(candidate.claims_used))))
    return {
      path: '/candidates',
      message: 'must cite only facts that were sent',
      keyword: 'semantic',
    };
  const unknown = unsent(audits.flatMap((audit) => auditFacts(audit.claims)));
  const ids: string[] = candidates.map((c) => c.angle_id);
  const referenced = [
    ...audits.map((a) => a.candidate),
    ...scores.map((s) => s.candidate),
    recommended,
  ];
  if (new Set(ids).size !== ids.length || referenced.some((id) => !ids.includes(id)))
    return { path: '/candidates', message: 'must match their metadata', keyword: 'semantic' };
  return unknown
    ? { path: '/audits', message: 'must cite only facts that were sent', keyword: 'semantic' }
    : undefined;
}

export const rewriteCaptionField = 'content.rewrite_caption_field';
/** Instagram's caption limit, also the saved caption's limit. */
export const CAPTION_MAX_CHARS = 2200;

/** The rewrite target must appear exactly once; the rewrite gets the room left under the limit. */
export function rewriteTarget(
  caption: string,
  currentText: string,
): { maxChars: number } | { error: 'missing' | 'repeated' } {
  const first = caption.indexOf(currentText);
  if (first < 0) return { error: 'missing' };
  if (caption.indexOf(currentText, first + currentText.length) >= 0) return { error: 'repeated' };
  return { maxChars: CAPTION_MAX_CHARS - (caption.length - currentText.length) };
}

/** The caption with its one occurrence of the target replaced (no replacement patterns). */
export function replaceTarget(caption: string, currentText: string, replacement: string) {
  const at = caption.indexOf(currentText);
  return caption.slice(0, at) + replacement + caption.slice(at + currentText.length);
}

/** Rewrite options may cite only facts that were sent and must fit `max_chars`. */
export function checkRewriteOutput(
  input: ContentRewriteCaptionFieldInput,
  output: ContentRewriteCaptionFieldOutput,
): ValidationIssue | undefined {
  const sent = sentFacts(input);
  const { options, audits } = output;
  const long = options.findIndex((option) => option.text.length > input.max_chars);
  if (long >= 0)
    return {
      path: `/options/${String(long)}/text`,
      message: 'must fit max_chars',
      keyword: 'semantic',
    };
  const unsent = (ids: string[]) => ids.some((id) => !sent.has(id));
  if (unsent(options.flatMap((option) => claimFacts(option.claims_used))))
    return {
      path: '/options',
      message: 'must cite only facts that were sent',
      keyword: 'semantic',
    };
  if (unsent(audits.flatMap((audit) => auditFacts(audit.claims))))
    return { path: '/audits', message: 'must cite only facts that were sent', keyword: 'semantic' };
  return undefined;
}

/** The facts a captions candidate states, or undefined when the output has no such candidate. */
export function candidateFacts(
  output: ContentGenerateCaptionsOutput,
  candidateId: string,
): string[] | undefined {
  if (!('candidates' in output)) return undefined;
  const candidate = output.candidates.find((c) => c.angle_id === candidateId);
  if (!candidate) return undefined;
  const audit = output.audits.find((a) => a.candidate === candidateId);
  return unique([...claimFacts(candidate.claims_used), ...auditFacts(audit?.claims)]);
}

/** The facts a rewrite option states; its audit is numbered from 1. */
export function optionFacts(output: ContentRewriteCaptionFieldOutput, index: number): string[] {
  const option = output.options[index];
  const audit = output.audits.find((a) => a.candidate === String(index + 1));
  return unique([...claimFacts(option?.claims_used ?? []), ...auditFacts(audit?.claims)]);
}

/** The content service refuses a brief whose pillar lists audiences that exclude the brief's. */
export function audienceOutsidePillar(fields: unknown, pillarId: string, segmentId: string) {
  const pillar = records(record(fields)['s7.pillars']).find((p) => p.id === pillarId);
  const audiences = Array.isArray(pillar?.audiences) ? pillar.audiences : [];
  return audiences.length > 0 && !audiences.includes(segmentId);
}
