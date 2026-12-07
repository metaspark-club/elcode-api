import { fixtures } from '@elcode-org/contracts';
import type { OperationRequest } from '@elcode-org/contracts';
import { buildOperationRequest } from '../src/ai-integration/worker/operation-contract.js';
import type { AiOperation } from '../src/ai-integration/ai-operations.repository.js';
import type { Dependency, Json } from '../src/ai-integration/input-hash.js';
import { generateCaptions } from '../src/content/caption.rules.js';
import { detectConflicts } from '../src/knowledge/conflict-detection.rules.js';
import { analyseAnswers } from '../src/strategy/strategy-ai.rules.js';

const base = fixtures['operation-request']?.valid['parse-document'] as OperationRequest;
const operation = (type: AiOperation['type']) => ({
  brandId: base.brand_id,
  type,
  requestId: base.request_id,
  snapshotId: base.snapshot_id,
  inputHash: base.input_hash.slice('sha256:'.length),
});
const input = (name: keyof typeof fixtures) => fixtures[name]?.valid['happy-path'] as Json;
const pin = (record_type: string, record_id: string): Dependency => ({
  record_type,
  record_id,
  revision: 1,
});

describe('buildOperationRequest refusals', () => {
  it('names a conflict statement that is not pinned', () => {
    const [pinned, unpinned] = [
      '019a8f00-0000-7000-8000-0000000000a1',
      '019a8f00-0000-7000-8000-0000000000a2',
    ] as const;
    const statement = (id: string) => ({
      id,
      text: 'A statement.',
      source: 'A source',
      date: null,
    });
    const snapshot = {
      input: {
        clusters: [{ cluster_id: 'c', statements: [statement(pinned), statement(unpinned)] }],
      },
      dependsOn: [pin('fact', pinned)],
    };
    expect(
      buildOperationRequest(operation(detectConflicts), {
        ...snapshot,
        dependsOn: [pin('fact', pinned), pin('evidence', unpinned)],
      }),
    ).toHaveProperty('request');
    expect(buildOperationRequest(operation(detectConflicts), snapshot)).toEqual({
      refused: 'statement_not_pinned',
    });
  });

  it('names answer pins that do not match the answers', () => {
    const answerId = '7b1c2f4e-3a52-4d8e-9c10-5e6f7a8b9c01';
    const snapshot = { input: input('ingestion-analyse-answers-input'), dependsOn: [] };
    expect(buildOperationRequest(operation(analyseAnswers), snapshot)).toEqual({
      refused: 'answer_pins_mismatch',
    });
    expect(
      buildOperationRequest(operation(analyseAnswers), {
        ...snapshot,
        dependsOn: [pin('answer_revision', answerId)],
      }),
    ).toHaveProperty('request');
  });

  it('names an input that does not match its operation contract', () => {
    expect(
      buildOperationRequest(operation(generateCaptions), { input: {}, dependsOn: [] }),
    ).toEqual({ refused: 'input_invalid' });
  });
});
