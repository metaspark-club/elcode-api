import type { ValidationIssue } from '@elcode-org/contracts';

export const generateCaptions = 'content.generate_captions';

const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
const records = (value: unknown) => (Array.isArray(value) ? value.map(record) : []);
const factIds = (claims: unknown) =>
  records(claims).flatMap((claim) => (typeof claim.fact_id === 'string' ? [claim.fact_id] : []));
const unique = (ids: string[]) => [...new Set(ids)];

/** The request as sent: the embedded snapshot takes the ID of the stored input snapshot. */
export function withSnapshotId(input: unknown, snapshotId: string) {
  const body = record(input);
  return { ...body, snapshot: { ...record(body.snapshot), snapshot_id: snapshotId } };
}

/** A caption may only cite facts that were sent to the service, in its claims or its audit. */
export function checkCaptionOutput(input: unknown, output: unknown): ValidationIssue | undefined {
  const sent = new Set(factIds(record(record(input).snapshot).fact_ledger));
  const unsent = (ids: string[]) => ids.some((id) => !sent.has(id));
  const candidates = records(record(output).candidates);
  if (unsent(candidates.flatMap((candidate) => factIds(candidate.claims_used))))
    return {
      path: '/candidates',
      message: 'must cite only facts that were sent',
      keyword: 'semantic',
    };
  const unknown = unsent(records(record(output).audits).flatMap((audit) => factIds(audit.claims)));
  const ids = candidates.map((c) => c.angle_id);
  const referenced = [
    ...records(record(output).audits).map((a) => a.candidate),
    ...records(record(output).scores).map((s) => s.candidate),
    ...(ids.length > 0 ? [record(output).recommended] : []),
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
export function checkRewriteOutput(input: unknown, output: unknown): ValidationIssue | undefined {
  const body = record(input);
  const sent = new Set(factIds(record(body.snapshot).fact_ledger));
  const maxChars = typeof body.max_chars === 'number' ? body.max_chars : CAPTION_MAX_CHARS;
  const options = records(record(output).options);
  const long = options.findIndex(
    (option) => typeof option.text === 'string' && option.text.length > maxChars,
  );
  if (long >= 0)
    return {
      path: `/options/${String(long)}/text`,
      message: 'must fit max_chars',
      keyword: 'semantic',
    };
  const unsent = (ids: string[]) => ids.some((id) => !sent.has(id));
  if (unsent(options.flatMap((option) => factIds(option.claims_used))))
    return {
      path: '/options',
      message: 'must cite only facts that were sent',
      keyword: 'semantic',
    };
  if (unsent(records(record(output).audits).flatMap((audit) => factIds(audit.claims))))
    return { path: '/audits', message: 'must cite only facts that were sent', keyword: 'semantic' };
  return undefined;
}

/** The facts a captions candidate states, or undefined when the output has no such candidate. */
export function candidateFacts(output: unknown, candidateId: string): string[] | undefined {
  const body = record(output);
  const candidate = records(body.candidates).find((c) => c.angle_id === candidateId);
  if (!candidate) return undefined;
  const audit = records(body.audits).find((a) => a.candidate === candidateId);
  return unique([...factIds(candidate.claims_used), ...factIds(audit?.claims)]);
}

/** The facts a rewrite option states; its audit is numbered from 1. */
export function optionFacts(output: unknown, index: number): string[] {
  const body = record(output);
  const option = records(body.options)[index];
  const audit = records(body.audits).find((a) => a.candidate === String(index + 1));
  return unique([...factIds(option?.claims_used), ...factIds(audit?.claims)]);
}

/** The content service refuses a brief whose pillar lists audiences that exclude the brief's. */
export function audienceOutsidePillar(fields: unknown, pillarId: string, segmentId: string) {
  const pillar = records(record(fields)['s7.pillars']).find((p) => p.id === pillarId);
  const audiences = Array.isArray(pillar?.audiences) ? pillar.audiences : [];
  return audiences.length > 0 && !audiences.includes(segmentId);
}
