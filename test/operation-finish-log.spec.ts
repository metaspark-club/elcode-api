import type { AiOperation } from '../src/ai-integration/ai-operations.repository.js';
import { finishLogFields } from '../src/ai-integration/worker/operation-finish-log.js';

const at = (seconds: number) => new Date(Date.UTC(2026, 11, 14, 9, 0, seconds));
const operation: AiOperation = {
  id: '019a8f00-0000-7000-8000-000000000001',
  brandId: '019a8f00-0000-7000-8000-0000000000b1',
  type: 'content.generate_captions',
  state: 'failed',
  step: null,
  requestId: 'request-1',
  snapshotId: '019a8f00-0000-7000-8000-0000000000c1',
  inputHash: 'a'.repeat(64),
  aiOperationId: 'ai-1',
  attempts: 2,
  nextAttemptAt: null,
  leaseExpiresAt: null,
  deadlineAt: at(600),
  failureCode: 'ai_failed',
  failureReason: 'PRIVATE failure text from the service',
  startedAt: at(20),
  firstStartedAt: at(2),
  finishedAt: at(30),
  aiDurationMs: 25_000,
  finishLoggedAt: null,
  createdAt: at(0),
  updatedAt: at(30),
};

describe('finishLogFields (D-49)', () => {
  it('holds identifiers, outcome, times and usage figures only', () => {
    const fields = finishLogFields(operation, [
      {
        kind: 'text',
        model: 'model-a',
        requests: 3,
        unpricedRequests: 0,
        inputTokens: 900,
        outputTokens: 100,
        cost: '0.0300000000',
        currency: 'EGP',
      },
    ]);
    expect(Object.keys(fields).sort()).toEqual(
      [
        'brand_id',
        'operation_id',
        'request_id',
        'operation_type',
        'state',
        'failure_code',
        'attempts',
        'total_ms',
        'processing_ms',
        'ai_ms',
        'usage_reported',
        'cost_complete',
        'requests',
        'unpriced_requests',
        'input_tokens',
        'output_tokens',
        'cost',
      ].sort(),
    );
    expect(fields).toMatchObject({
      total_ms: 30_000,
      processing_ms: 28_000,
      ai_ms: 25_000,
      cost: { EGP: '0.03' },
    });
    // No input, output, prompt, snapshot or failure text reaches the log.
    const text = JSON.stringify(fields);
    expect(text).not.toContain('PRIVATE');
    expect(text).not.toContain(operation.snapshotId);
    expect(text).not.toContain(operation.inputHash);
  });
});
