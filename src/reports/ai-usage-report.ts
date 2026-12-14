import type { AiOperation } from '../ai-integration/ai-operations.repository.js';
import {
  addCosts,
  operationDurations,
  summarizeUsage,
} from '../ai-integration/operation-usage.rules.js';
import type { UsageRow, UsageSummary } from '../ai-integration/operation-usage.rules.js';
import type { OperationState } from '../ai-integration/state-machines.js';

/** An operation, with the post it was run for, or null for brand-wide work (D-49). */
export interface ReportedOperation {
  operation: AiOperation;
  postId: string | null;
}

export interface OperationLine {
  operationId: string;
  requestId: string;
  type: string;
  state: OperationState;
  failureCode: string | null;
  postId: string | null;
  attempts: number;
  createdAt: string;
  totalMs: number | null;
  processingMs: number | null;
  aiMs: number | null;
  usage: UsageSummary;
}

export interface UsageGroup<Key> {
  key: Key;
  operations: number;
  states: Partial<Record<OperationState, number>>;
  /** Operations that have finished; the times and `complete` cover only these. */
  finished: number;
  /** Finished operations whose service reported no usage. */
  notReported: number;
  requests: number;
  unpricedRequests: number;
  inputTokens: number | null;
  outputTokens: number | null;
  cost: Record<string, string>;
  /** Every finished operation reported usage with every send priced. */
  complete: boolean;
  totalMs: number;
  processingMs: number;
  aiMs: number;
}

export interface UsageReport {
  operations: OperationLine[];
  byPost: UsageGroup<string | null>[];
  byType: UsageGroup<string>[];
  total: UsageGroup<'total'>;
}

const finished = (state: OperationState) =>
  state === 'succeeded' || state === 'failed' || state === 'cancelled';

function line({ operation, postId }: ReportedOperation, usage: readonly UsageRow[]): OperationLine {
  return {
    operationId: operation.id,
    requestId: operation.requestId,
    type: operation.type,
    state: operation.state,
    failureCode: operation.failureCode,
    postId,
    attempts: operation.attempts,
    createdAt: operation.createdAt.toISOString(),
    ...operationDurations(operation),
    usage: summarizeUsage(operation.aiDurationMs, usage),
  };
}

const sumKnown = (values: (number | null)[]) => {
  const known = values.filter((value) => value !== null);
  return known.length ? known.reduce((sum, value) => sum + value, 0) : null;
};

function group<Key>(key: Key, lines: readonly OperationLine[]): UsageGroup<Key> {
  const states: Partial<Record<OperationState, number>> = {};
  for (const { state } of lines) states[state] = (states[state] ?? 0) + 1;
  const done = lines.filter((item) => finished(item.state));
  return {
    key,
    operations: lines.length,
    states,
    finished: done.length,
    notReported: done.filter((item) => !item.usage.reported).length,
    requests: lines.reduce((sum, item) => sum + item.usage.requests, 0),
    unpricedRequests: lines.reduce((sum, item) => sum + item.usage.unpricedRequests, 0),
    inputTokens: sumKnown(lines.map((item) => item.usage.inputTokens)),
    outputTokens: sumKnown(lines.map((item) => item.usage.outputTokens)),
    cost: addCosts(lines.map((item) => item.usage.cost)),
    // A group with nothing finished yet is never complete: its cost isn't known.
    complete: done.length > 0 && done.every((item) => item.usage.complete),
    totalMs: done.reduce((sum, item) => sum + (item.totalMs ?? 0), 0),
    processingMs: done.reduce((sum, item) => sum + (item.processingMs ?? 0), 0),
    aiMs: done.reduce((sum, item) => sum + (item.aiMs ?? 0), 0),
  };
}

function groupBy<Key>(lines: readonly OperationLine[], keyOf: (item: OperationLine) => Key) {
  const groups = new Map<Key, OperationLine[]>();
  for (const item of lines) groups.set(keyOf(item), [...(groups.get(keyOf(item)) ?? []), item]);
  return [...groups].map(([key, items]) => group(key, items));
}

/**
 * D-49's report: each operation, then totals per post (brand-wide work last, under null), per
 * type and overall. Operations still running count, with no durations, so nothing is hidden.
 */
export function buildUsageReport(
  operations: readonly ReportedOperation[],
  usage: ReadonlyMap<string, readonly UsageRow[]>,
): UsageReport {
  const lines = operations.map((item) => line(item, usage.get(item.operation.id) ?? []));
  const byPost = groupBy(lines, (item) => item.postId).sort(
    (a, b) => Number(a.key === null) - Number(b.key === null),
  );
  return {
    operations: lines,
    byPost,
    byType: groupBy(lines, (item) => item.type).sort((a, b) => a.key.localeCompare(b.key)),
    total: group('total' as const, lines),
  };
}

function costText({
  cost,
  complete,
  finished = 1,
}: {
  cost: Record<string, string>;
  complete: boolean;
  finished?: number;
}) {
  const amounts = Object.entries(cost).map(([currency, value]) => `${value} ${currency}`);
  if (amounts.length === 0 && finished === 0) return 'in progress';
  if (amounts.length === 0) return complete ? 'none charged' : 'not reported';
  return `${amounts.join(' + ')}${complete ? '' : ' (incomplete)'}`;
}

const seconds = (ms: number | null) => (ms === null ? '-' : `${(ms / 1000).toFixed(1)} s`);
const tokens = (value: number | null) => (value === null ? '-' : String(value));

function groupText(title: string, item: UsageGroup<unknown>) {
  const states = Object.entries(item.states)
    .map(([state, count]) => `${String(count)} ${state}`)
    .join(', ');
  const gaps = [
    item.notReported ? `${String(item.notReported)} operations without usage` : '',
    item.unpricedRequests ? `${String(item.unpricedRequests)} unpriced requests` : '',
  ].filter(Boolean);
  return [
    `${title}: ${String(item.operations)} operations (${states})`,
    `  cost: ${costText(item)}${gaps.length ? `; ${gaps.join(', ')}` : ''}`,
    `  time: total ${seconds(item.totalMs)}, processing ${seconds(item.processingMs)}, AI ${seconds(item.aiMs)}`,
    `  requests ${String(item.requests)}, tokens in ${tokens(item.inputTokens)}, out ${tokens(item.outputTokens)}`,
  ].join('\n');
}

/** Plain text for the terminal. Costs are never shown as zero when they were not reported. */
export function formatUsageReport(report: UsageReport, options: { operations: boolean }) {
  const sections = [
    groupText('Total', report.total),
    ...report.byPost.map((item) => groupText(item.key ? `Post ${item.key}` : 'Brand-wide', item)),
    ...report.byType.map((item) => groupText(item.key, item)),
  ];
  if (options.operations)
    sections.push(
      report.operations
        .map(
          (item) =>
            `${item.operationId} ${item.type} ${item.state}${item.failureCode ? ` (${item.failureCode})` : ''}` +
            ` post ${item.postId ?? '-'}: ${costText({ ...item.usage, finished: finished(item.state) ? 1 : 0 })},` +
            ` total ${seconds(item.totalMs)}, processing ${seconds(item.processingMs)}, AI ${seconds(item.aiMs)}`,
        )
        .join('\n'),
    );
  return `${sections.join('\n\n')}\n`;
}
