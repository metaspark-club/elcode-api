import type { OperationUsage, OperationUsageEntry } from '@elcode-org/contracts';
import {
  addDecimals,
  checkUsage,
  normalizeDecimal,
  operationDurations,
  summarizeUsage,
} from '../src/ai-integration/operation-usage.rules.js';

const text: OperationUsageEntry = {
  kind: 'text',
  model: 'Qwen3.8-27B-FP8',
  requests: 7,
  unpriced_requests: 0,
  input_tokens: 30412,
  output_tokens: 8530,
  cost: '0.2875',
  currency: 'EGP',
};
const usage = (entries: OperationUsageEntry[]): OperationUsage => ({ duration_ms: 1200, entries });

describe('checkUsage', () => {
  it('accepts reported usage and keeps each entry', () => {
    const image: OperationUsageEntry = {
      ...text,
      kind: 'image',
      model: 'flux',
      requests: 3,
      unpriced_requests: 1,
      input_tokens: null,
      output_tokens: null,
      cost: '1.29',
    };
    expect(checkUsage(usage([text, image]))).toEqual({
      valid: true,
      durationMs: 1200,
      entries: [text, image],
    });
  });

  it('accepts an operation that made no model call', () => {
    expect(checkUsage(usage([]))).toEqual({ valid: true, durationMs: 1200, entries: [] });
  });

  it.each<[string, OperationUsageEntry[]]>([
    ['more unpriced sends than sends', [{ ...text, unpriced_requests: 8 }]],
    ['a cost without a currency', [{ ...text, currency: null }]],
    ['a currency without a cost', [{ ...text, cost: null }]],
    ['a cost when no send was priced', [{ ...text, unpriced_requests: 7 }]],
    ['two entries for one kind and model', [text, { ...text, requests: 1 }]],
  ])('rejects %s', (_reason, entries) => {
    expect(checkUsage(usage(entries))).toMatchObject({ valid: false });
  });

  it('allows the same model under two kinds', () => {
    expect(checkUsage(usage([text, { ...text, kind: 'vision' }]))).toMatchObject({ valid: true });
  });
});

describe('decimal costs', () => {
  it('adds without floating-point error', () => {
    expect(addDecimals(['0.1', '0.2'])).toBe('0.3');
    expect(addDecimals(['0.2875', '1.29', '0.0000000001'])).toBe('1.5775000001');
    expect(addDecimals(['12', '3.5'])).toBe('15.5');
    expect(addDecimals([])).toBe('0');
  });

  it('normalizes database numerics', () => {
    expect(normalizeDecimal('0.2875000000')).toBe('0.2875');
    expect(normalizeDecimal('15.0000000000')).toBe('15');
    expect(normalizeDecimal('0')).toBe('0');
  });

  it('refuses text that is not a non-negative decimal', () => {
    expect(() => addDecimals(['-1'])).toThrow();
    expect(() => addDecimals(['1e3'])).toThrow();
  });
});

describe('summarizeUsage', () => {
  const row = {
    kind: 'text' as const,
    model: 'a',
    requests: 3,
    unpricedRequests: 0,
    inputTokens: 100,
    outputTokens: 20,
    cost: '0.1000000000',
    currency: 'EGP',
  };

  it('says not reported, with no cost, when the service sent no usage', () => {
    expect(summarizeUsage(null, [])).toEqual({
      reported: false,
      complete: false,
      requests: 0,
      unpricedRequests: 0,
      inputTokens: null,
      outputTokens: null,
      cost: {},
    });
  });

  it('totals each currency on its own and never adds them together', () => {
    const summary = summarizeUsage(10, [
      row,
      { ...row, model: 'b', cost: '0.2', inputTokens: null },
      { ...row, model: 'c', cost: '1.5', currency: 'USD', outputTokens: null },
    ]);
    expect(summary).toEqual({
      reported: true,
      complete: true,
      requests: 9,
      unpricedRequests: 0,
      inputTokens: 200,
      outputTokens: 40,
      cost: { EGP: '0.3', USD: '1.5' },
    });
  });

  it('is incomplete when any send was not priced', () => {
    const summary = summarizeUsage(10, [
      row,
      { ...row, kind: 'image', unpricedRequests: 3, cost: null, currency: null },
    ]);
    expect(summary).toMatchObject({ complete: false, unpricedRequests: 3, cost: { EGP: '0.1' } });
  });

  it('is complete for a reported operation that made no model call', () => {
    expect(summarizeUsage(5, [])).toMatchObject({ reported: true, complete: true, cost: {} });
  });
});

describe('operationDurations', () => {
  const at = (seconds: number) => new Date(Date.UTC(2026, 11, 14, 9, 0, seconds));

  it('measures total from creation and processing from the first start, across retries', () => {
    expect(
      operationDurations({
        createdAt: at(0),
        firstStartedAt: at(2),
        finishedAt: at(30),
        aiDurationMs: 25_000,
      }),
    ).toEqual({ totalMs: 30_000, processingMs: 28_000, aiMs: 25_000 });
  });

  it('has no processing time for an operation cancelled before it started', () => {
    expect(
      operationDurations({
        createdAt: at(0),
        firstStartedAt: null,
        finishedAt: at(4),
        aiDurationMs: null,
      }),
    ).toEqual({ totalMs: 4_000, processingMs: null, aiMs: null });
  });

  it('has no durations before the operation finishes', () => {
    expect(
      operationDurations({
        createdAt: at(0),
        firstStartedAt: at(1),
        finishedAt: null,
        aiDurationMs: null,
      }),
    ).toEqual({ totalMs: null, processingMs: null, aiMs: null });
  });
});
