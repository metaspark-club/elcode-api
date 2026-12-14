import type { AiOperation } from '../src/ai-integration/ai-operations.repository.js';
import type { UsageRow } from '../src/ai-integration/operation-usage.rules.js';
import { buildUsageReport, formatUsageReport } from '../src/reports/ai-usage-report.js';

const brandId = '019a8f00-0000-7000-8000-0000000000b1';
const postA = '019a8f00-0000-7000-8000-0000000000a1';
const postB = '019a8f00-0000-7000-8000-0000000000a2';
const at = (seconds: number) => new Date(Date.UTC(2026, 11, 14, 9, 0, seconds));

let next = 0;
function operation(overrides: Partial<AiOperation>): AiOperation {
  next += 1;
  return {
    id: `019a8f00-0000-7000-8000-${String(next).padStart(12, '0')}`,
    brandId,
    type: 'content.generate_captions',
    state: 'succeeded',
    step: null,
    requestId: `request-${String(next)}`,
    snapshotId: '019a8f00-0000-7000-8000-0000000000c1',
    inputHash: 'a'.repeat(64),
    aiOperationId: `ai-${String(next)}`,
    attempts: 1,
    nextAttemptAt: null,
    leaseExpiresAt: null,
    deadlineAt: at(600),
    failureCode: null,
    failureReason: null,
    startedAt: at(1),
    firstStartedAt: at(1),
    finishedAt: at(11),
    aiDurationMs: 9_000,
    finishLoggedAt: null,
    createdAt: at(0),
    updatedAt: at(11),
    ...overrides,
  };
}
const row = (overrides: Partial<UsageRow> = {}): UsageRow => ({
  kind: 'text',
  model: 'text-model',
  requests: 4,
  unpricedRequests: 0,
  inputTokens: 1_000,
  outputTokens: 200,
  cost: '0.1000000000',
  currency: 'EGP',
  ...overrides,
});

describe('buildUsageReport', () => {
  const caption = operation({});
  const failedDesign = operation({
    type: 'content.generate_visual_draft',
    state: 'failed',
    failureCode: 'ai_failed',
  });
  const cancelled = operation({
    type: 'content.rewrite_caption_field',
    state: 'cancelled',
    firstStartedAt: null,
    startedAt: null,
    finishedAt: at(3),
    aiDurationMs: null,
  });
  const otherPost = operation({ type: 'content.generate_captions' });
  const brandWide = operation({ type: 'ingestion.extract_evidence', finishedAt: at(5) });
  const running = operation({ state: 'running', finishedAt: null, aiDurationMs: null });
  const usage = new Map<string, UsageRow[]>([
    [caption.id, [row()]],
    [
      failedDesign.id,
      [
        row({ cost: '0.05' }),
        row({
          kind: 'image',
          model: 'image-model',
          requests: 3,
          unpricedRequests: 1,
          inputTokens: null,
          outputTokens: null,
          cost: '1.29',
        }),
      ],
    ],
    [otherPost.id, [row({ cost: '2', currency: 'USD' })]],
    [brandWide.id, [row({ cost: '0.01' })]],
  ]);
  const report = buildUsageReport(
    [
      { operation: caption, postId: postA },
      { operation: failedDesign, postId: postA },
      { operation: cancelled, postId: postA },
      { operation: otherPost, postId: postB },
      { operation: brandWide, postId: null },
      { operation: running, postId: postA },
    ],
    usage,
  );

  it('totals every operation of a post, failed and cancelled included', () => {
    const post = report.byPost.find((group) => group.key === postA);
    expect(post).toMatchObject({
      operations: 4,
      states: { succeeded: 1, failed: 1, cancelled: 1, running: 1 },
      requests: 11,
      unpricedRequests: 1,
      notReported: 1,
      complete: false,
      cost: { EGP: '1.44' },
    });
  });

  it('keeps brand-wide work apart from posts', () => {
    expect(report.byPost.map((group) => group.key)).toEqual([postA, postB, null]);
    expect(report.byPost.at(-1)).toMatchObject({ operations: 1, cost: { EGP: '0.01' } });
  });

  it('never adds different currencies together', () => {
    expect(report.total.cost).toEqual({ EGP: '1.45', USD: '2' });
  });

  it('marks a group complete only when every finished operation was fully priced', () => {
    expect(report.byPost.find((group) => group.key === postB)).toMatchObject({ complete: true });
    expect(report.total.complete).toBe(false);
  });

  it('sums durations of finished operations only', () => {
    const post = report.byPost.find((group) => group.key === postA);
    expect(post).toMatchObject({
      totalMs: 11_000 + 11_000 + 3_000,
      processingMs: 20_000,
      aiMs: 18_000,
    });
  });

  it('groups by operation type', () => {
    expect(report.byType.find((group) => group.key === 'content.generate_captions')).toMatchObject({
      operations: 3,
      cost: { EGP: '0.1', USD: '2' },
    });
  });

  it('lists each operation with its own durations and usage', () => {
    expect(report.operations.find((item) => item.operationId === cancelled.id)).toMatchObject({
      postId: postA,
      state: 'cancelled',
      totalMs: 3_000,
      processingMs: null,
      usage: { reported: false, cost: {} },
    });
  });
});

describe('formatUsageReport', () => {
  it('writes not reported, never zero, for an operation without usage', () => {
    const missing = operation({ aiDurationMs: null });
    const text = formatUsageReport(
      buildUsageReport([{ operation: missing, postId: postA }], new Map()),
      { operations: true },
    );
    expect(text).toContain('not reported');
    expect(text).not.toMatch(/\b0 EGP\b/);
  });

  it('shows a post whose operations are all running as in progress, never as free', () => {
    const running = operation({ state: 'running', finishedAt: null, aiDurationMs: null });
    const report = buildUsageReport([{ operation: running, postId: postA }], new Map());
    expect(report.total).toMatchObject({ finished: 0, complete: false, cost: {} });
    const text = formatUsageReport(report, { operations: true });
    expect(text).toContain('cost: in progress');
    expect(text).not.toContain('none charged');
  });

  it('marks an incomplete total', () => {
    const partly = operation({});
    const text = formatUsageReport(
      buildUsageReport(
        [{ operation: partly, postId: postA }],
        new Map([[partly.id, [row({ unpricedRequests: 1 })]]]),
      ),
      { operations: false },
    );
    expect(text).toContain('0.1 EGP (incomplete)');
  });
});
