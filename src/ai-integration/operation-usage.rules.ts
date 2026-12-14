import type { OperationUsage, OperationUsageEntry } from '@elcode-org/contracts';

/** Usage the AI service reported with a finished status, after the contract's semantic rules. */
export type CheckedUsage =
  | { valid: true; durationMs: number; entries: OperationUsageEntry[] }
  | { valid: false; reason: string };

/**
 * Applies the semantic rules the `operation-usage-entry` schema can't express (D-49). Usage that
 * breaks them is not stored at all, so a total is never built from figures that contradict
 * themselves.
 */
export function checkUsage(usage: OperationUsage): CheckedUsage {
  const seen = new Set<string>();
  for (const entry of usage.entries) {
    const key = `${entry.kind}\u0000${entry.model}`;
    if (seen.has(key)) return { valid: false, reason: 'duplicate_entry' };
    seen.add(key);
    if (entry.unpriced_requests > entry.requests)
      return { valid: false, reason: 'unpriced_above_requests' };
    if ((entry.cost === null) !== (entry.currency === null))
      return { valid: false, reason: 'cost_without_currency' };
    if (entry.cost !== null && entry.unpriced_requests === entry.requests)
      return { valid: false, reason: 'cost_without_priced_request' };
  }
  return { valid: true, durationMs: usage.duration_ms, entries: usage.entries };
}

const decimal = /^(0|[1-9][0-9]*)(?:\.([0-9]+))?$/;

function parse(value: string) {
  const match = decimal.exec(value);
  if (!match) throw new Error('Not a non-negative decimal');
  const [, whole = '0', fraction = ''] = match;
  return { digits: BigInt(whole + fraction), scale: fraction.length };
}

/** Drops trailing zeros, as Postgres `numeric` text pads to the column's scale. */
export function normalizeDecimal(value: string): string {
  return addDecimals([value]);
}

/** Exact sum of decimal strings; costs are never added as floating-point numbers. */
export function addDecimals(values: readonly string[]): string {
  const parsed = values.map(parse);
  const scale = Math.max(0, ...parsed.map((value) => value.scale));
  const total = parsed.reduce(
    (sum, { digits, scale: own }) => sum + digits * 10n ** BigInt(scale - own),
    0n,
  );
  const text = total.toString().padStart(scale + 1, '0');
  const whole = text.slice(0, text.length - scale);
  const fraction = text.slice(text.length - scale).replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole;
}

/** One stored usage row, as `ai_operation_usage` holds it. */
export interface UsageRow {
  kind: string;
  model: string;
  requests: number;
  unpricedRequests: number;
  inputTokens: number | null;
  outputTokens: number | null;
  cost: string | null;
  currency: string | null;
}

export interface UsageSummary {
  /** Whether the AI service reported usage at all. */
  reported: boolean;
  /** Reported, with every send priced. Only then is `cost` the operation's whole cost. */
  complete: boolean;
  requests: number;
  unpricedRequests: number;
  inputTokens: number | null;
  outputTokens: number | null;
  /** Exact totals by ISO 4217 currency; currencies are never added together. */
  cost: Record<string, string>;
}

function sumKnown(values: readonly (number | null)[]) {
  const known = values.filter((value) => value !== null);
  return known.length === 0 ? null : known.reduce((sum, value) => sum + value, 0);
}

function costByCurrency(rows: readonly Pick<UsageRow, 'cost' | 'currency'>[]) {
  const byCurrency = new Map<string, string[]>();
  for (const { cost, currency } of rows)
    if (cost !== null && currency !== null)
      byCurrency.set(currency, [...(byCurrency.get(currency) ?? []), cost]);
  return Object.fromEntries(
    [...byCurrency].sort(([a], [b]) => a.localeCompare(b)).map(([c, v]) => [c, addDecimals(v)]),
  );
}

/**
 * An operation's usage (D-49). `aiDurationMs` is set exactly when the service reported usage,
 * so an operation without it is *not reported*, never free.
 */
export function summarizeUsage(
  aiDurationMs: number | null,
  rows: readonly UsageRow[],
): UsageSummary {
  const reported = aiDurationMs !== null;
  const unpricedRequests = rows.reduce((sum, row) => sum + row.unpricedRequests, 0);
  return {
    reported,
    complete: reported && unpricedRequests === 0,
    requests: rows.reduce((sum, row) => sum + row.requests, 0),
    unpricedRequests,
    inputTokens: sumKnown(rows.map((row) => row.inputTokens)),
    outputTokens: sumKnown(rows.map((row) => row.outputTokens)),
    cost: costByCurrency(rows),
  };
}

/** Adds cost totals by currency, each exactly. */
export function addCosts(costs: readonly Record<string, string>[]): Record<string, string> {
  return costByCurrency(
    costs.flatMap((cost) =>
      Object.entries(cost).map(([currency, value]) => ({ cost: value, currency })),
    ),
  );
}

/**
 * D-49's durations: *total* is what the user waits for, *processing* runs from the first start
 * across every retry, and *AI time* is what the service reported.
 */
export function operationDurations(operation: {
  createdAt: Date;
  firstStartedAt: Date | null;
  finishedAt: Date | null;
  aiDurationMs: number | null;
}) {
  const { createdAt, firstStartedAt, finishedAt, aiDurationMs } = operation;
  const since = (start: Date | null) =>
    finishedAt && start ? Math.max(0, finishedAt.getTime() - start.getTime()) : null;
  return {
    totalMs: since(createdAt),
    processingMs: since(firstStartedAt),
    aiMs: finishedAt ? aiDurationMs : null,
  };
}
