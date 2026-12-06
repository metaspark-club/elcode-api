import type { ValidationIssue } from '@elcode-org/contracts';

export const generateCaptions = 'content.generate_captions';

const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
const records = (value: unknown) => (Array.isArray(value) ? value.map(record) : []);

/** The request as sent: the embedded snapshot takes the ID of the stored input snapshot. */
export function withSnapshotId(input: unknown, snapshotId: string) {
  const body = record(input);
  return { ...body, snapshot: { ...record(body.snapshot), snapshot_id: snapshotId } };
}

/** A caption may only cite facts that were sent to the service. */
export function checkCaptionOutput(input: unknown, output: unknown): ValidationIssue | undefined {
  const sent = new Set(records(record(record(input).snapshot).fact_ledger).map((f) => f.fact_id));
  const unknown = records(record(output).audits)
    .flatMap((audit) => records(audit.claims))
    .some((claim) => typeof claim.fact_id === 'string' && !sent.has(claim.fact_id));
  const ids = records(record(output).candidates).map((c) => c.angle_id);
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
