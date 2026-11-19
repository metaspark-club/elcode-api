import { createHash } from 'node:crypto';
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json | undefined };
export interface Dependency {
  kind: string;
  id: string;
  revisionId: string;
}
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean')
    return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('Expected a finite JSON number');
    return JSON.stringify(value);
  }
  if (typeof value !== 'object') throw new TypeError('Expected a JSON value');
  if (Array.isArray(value)) return `[${Array.from(value, canonicalJson).join(',')}]`;
  return `{${Object.entries(value)
    .filter(([, child]) => child !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
    .join(',')}}`;
}
export function hashInput(input: Json, dependsOn: Dependency[]): string {
  return createHash('sha256')
    .update(
      canonicalJson({
        input,
        dependsOn: dependsOn.map(({ kind, id, revisionId }) => ({ kind, id, revisionId })),
      }),
    )
    .digest('hex');
}
