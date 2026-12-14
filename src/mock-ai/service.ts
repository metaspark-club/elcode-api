import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type {
  ContentGenerateVisualDraftInput,
  ContentRegenerateBackgroundInput,
  OperationRequest,
  OperationResult,
  OperationStatus,
  OperationSubmission,
  OperationUsage,
  Provenance,
  SystemEchoInput,
} from '@elcode-org/contracts';
import { MOCK_CLOCK } from './clock.js';
import type { Clock } from './clock.js';
import { MOCK_CONFIG } from './config.js';
import type { MockAiConfig } from './config.js';
import { generateVisualDraft } from '../designs/visual-draft.rules.js';
import { designAiTypes } from '../designs/design-ai.rules.js';
import {
  buildContentOutput,
  buildBackgroundOutput,
  buildRemoveBackgroundOutput,
  buildVisualDraftOutput,
  editScenario,
  isContentOperation,
  visualScenario,
} from './content.js';
import { MockAiError } from './errors.js';
import { buildIngestionOutput, ingestionFileError, isIngestionOperation } from './ingestion.js';
import { MockAiStore } from './store.js';
import type { StoredOperation } from './store.js';
import { echoScenario } from './validation.js';
import type { MockRequest } from './validation.js';

// Based on the contracts package's no-model provenance fixture.
const provenance: Provenance = {
  prompt_version: null,
  model: 'mock-ai',
  pipeline_version: 'mock-0.1.0',
};

/**
 * Fixed, clearly fake usage for every content and ingestion operation that finished (D-49), so the
 * pipeline and report run end to end. `system.echo` reports none: the *not reported* path. A
 * visual draft has one unpriced image request: the *incomplete* path.
 */
export function mockUsage(type: string, elapsedMs: number): OperationUsage | undefined {
  if (!type.startsWith('content.') && !type.startsWith('ingestion.')) return undefined;
  const text = {
    kind: 'text' as const,
    model: 'mock-text',
    requests: 2,
    unpriced_requests: 0,
    input_tokens: 1200,
    output_tokens: 300,
    cost: '0.0125',
    currency: 'EGP',
  };
  const image = {
    kind: 'image' as const,
    model: 'mock-image',
    requests: 2,
    unpriced_requests: 1,
    input_tokens: null,
    output_tokens: null,
    cost: '0.5',
    currency: 'EGP',
  };
  return {
    duration_ms: Math.round(elapsedMs),
    entries: type === generateVisualDraft ? [text, image] : [text],
  };
}

function echoOutput(request: OperationRequest): object {
  const { message, mock_scenario: scenario } = request.input as SystemEchoInput;
  // Keep fabricated output schema-valid even for a 1000-character input.
  const fabricated =
    message === 'Mock invented claim.' ? 'Another invented claim.' : 'Mock invented claim.';
  if (scenario === 'invalid_output') return { echo: message };
  return { message: scenario === 'fabricated_content' ? fabricated : message };
}

@Injectable()
export class MockAiService {
  constructor(
    @Inject(MockAiStore) private readonly store: MockAiStore,
    @Inject(MOCK_CONFIG) private readonly config: MockAiConfig,
    @Inject(MOCK_CLOCK) private readonly clock: Clock,
  ) {}

  submit(request: MockRequest): { submission: OperationSubmission; dropConnection: boolean } {
    const existing = this.store.findByRequestId(request.request_id);
    if (existing) {
      if (existing.request.input_hash !== request.input_hash) {
        throw new MockAiError(409, {
          code: 'request_conflict',
          message: 'Request ID has a different input hash',
          retryable: false,
        });
      }
      return {
        submission: {
          ...this.identity(existing),
          created: false,
          state: this.statusOf(existing).state,
        },
        dropConnection: false,
      };
    }
    if (
      echoScenario(request) === 'transient_error' &&
      this.store.firstTransientAttempt(request.request_id)
    ) {
      throw new MockAiError(503, {
        code: 'unavailable',
        message: 'Mock service temporarily unavailable',
        retryable: true,
      });
    }
    const operation: StoredOperation = {
      id: randomUUID(),
      request: structuredClone(request),
      createdAt: this.clock.now(),
      cancelled: false,
    };
    // No await between lookup and insertion: concurrent submits share this atomic section.
    this.store.add(operation);
    return {
      submission: { ...this.identity(operation), created: true, state: 'queued' },
      dropConnection: echoScenario(request) === 'submit_timeout',
    };
  }

  status(id: string): OperationStatus {
    return this.statusOf(this.find(id));
  }

  cancel(id: string): OperationStatus {
    const operation = this.find(id);
    const current = this.statusOf(operation);
    if (current.state === 'queued' || current.state === 'running') operation.cancelled = true;
    return this.statusOf(operation);
  }

  result(id: string): OperationResult {
    const operation = this.find(id);
    const state = this.statusOf(operation).state;
    if (state !== 'succeeded') {
      throw new MockAiError(409, {
        code: 'not_ready',
        message: 'Operation result is not available',
        retryable: state === 'queued' || state === 'running',
      });
    }
    const { request } = operation;
    const type = request.operation_type;
    const output = isIngestionOperation(type)
      ? buildIngestionOutput(type, request.input)
      : type === generateVisualDraft
        ? buildVisualDraftOutput(
            request.input as ContentGenerateVisualDraftInput,
            request.brand_id,
            operation.id,
          )
        : type === designAiTypes.background
          ? buildBackgroundOutput(
              request.input as ContentRegenerateBackgroundInput,
              request.brand_id,
              operation.id,
            )
          : type === designAiTypes.remove_background
            ? buildRemoveBackgroundOutput(request.brand_id, operation.id)
            : isContentOperation(type)
              ? buildContentOutput(type, request.input)
              : echoOutput(request);
    return {
      ...this.identity(operation),
      brand_id: request.brand_id,
      operation_type: request.operation_type,
      snapshot_id: request.snapshot_id,
      input_hash: request.input_hash,
      output,
      provenance: { ...provenance },
    };
  }

  private find(id: string): StoredOperation {
    const operation = this.store.findById(id);
    // Only generated IDs enter this map; any absent or malformed ID is a 404.
    if (!operation)
      throw new MockAiError(404, {
        code: 'not_found',
        message: 'Operation not found',
        retryable: false,
      });
    return operation;
  }

  private identity(operation: StoredOperation) {
    return {
      schema_version: 2 as const,
      operation_id: operation.id,
      request_id: operation.request.request_id,
    };
  }

  private statusOf(operation: StoredOperation): OperationStatus {
    const status = this.stateOf(operation);
    if (status.state === 'queued' || status.state === 'running') return status;
    const elapsed = Math.max(0, this.clock.now() - operation.createdAt);
    const usage = mockUsage(operation.request.operation_type, elapsed);
    return usage ? { ...status, usage } : status;
  }

  private stateOf(operation: StoredOperation): OperationStatus {
    const identity = this.identity(operation);
    if (operation.cancelled) return { ...identity, state: 'cancelled' };
    const { request } = operation;
    const visualInput =
      request.operation_type === generateVisualDraft
        ? (request.input as ContentGenerateVisualDraftInput)
        : undefined;
    const delay =
      echoScenario(request) === 'slow' ||
      (visualInput && visualScenario(visualInput) === 'slow') ||
      (Object.values(designAiTypes).some((type) => type === request.operation_type) &&
        editScenario(request.input) === 'slow')
        ? this.config.MOCK_AI_SLOW_DELAY_MS
        : this.config.MOCK_AI_SUCCESS_DELAY_MS;
    const elapsed = Math.max(0, this.clock.now() - operation.createdAt);
    if (elapsed < delay) {
      return {
        ...identity,
        state: 'running',
        progress_percent: Math.min(99, Math.floor((elapsed / delay) * 100)),
      };
    }
    const fileError = ingestionFileError(request.operation_type, request.input);
    if (fileError) return { ...identity, state: 'failed', error: fileError };
    if (visualInput) {
      if (
        visualScenario(visualInput) === 'needs_input' ||
        (visualInput.background_mode === 'asset' && visualInput.selected_asset_ids.length === 0)
      ) {
        return {
          ...identity,
          state: 'failed',
          error: {
            code: 'needs_input',
            message: 'Select a background asset',
            retryable: false,
            details: { needs_input: ['selected_asset_ids'] },
          },
        };
      }
    }
    if (echoScenario(request) === 'permanent_failure') {
      return {
        ...identity,
        state: 'failed',
        error: {
          code: 'mock_permanent_failure',
          message: 'Mock permanent failure',
          retryable: false,
        },
      };
    }
    return { ...identity, state: 'succeeded' };
  }
}
