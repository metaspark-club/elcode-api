import type {
  OperationRequest,
  OperationResult,
  Provenance,
  ValidationIssue,
} from '@elcode-org/contracts';
import type { Transaction } from '../../db/db.js';
import type { AiOperation } from '../ai-operations.repository.js';
import type { Dependency, Json } from '../input-hash.js';

/**
 * Per-type operation handlers (D-45).
 *
 * The pipeline calls a handler at fixed steps and owns everything generic: the request envelope,
 * the result envelope and identity checks, the operation row lock, attempt fencing, the move to
 * `succeeded`, failure records and diagnostics. A handler owns its feature's rules.
 *
 * Lock order inside the acceptance transaction, first to last. A handler's `lock` runs before the
 * pipeline locks the operation row; a handler that needs two of these takes them in this order,
 * and every cancel path takes the same order:
 *   1. ingestion freshness: the source-revision freshness reads (FOR SHARE);
 *   2. the strategy brand lock;
 *   3. the post lock;
 *   4. the operation row (always taken by the pipeline).
 */

export interface SnapshotContents {
  input: Json;
  dependsOn: Dependency[];
}

export type OperationIdentity = Pick<
  AiOperation,
  'brandId' | 'requestId' | 'type' | 'snapshotId' | 'inputHash'
>;

/** Why the worker refused to send an operation. A code only: never values from the input. */
export type RequestRefusal =
  | 'request_invalid'
  | 'input_invalid'
  | 'statement_not_pinned'
  | 'source_pin_count'
  | 'source_pin_mismatch'
  | 'source_photo_unavailable'
  | 'answer_pins_mismatch';

/**
 * Data a run loads for its request that the snapshot must not hold, such as storage keys. The
 * pipeline passes `data` to `buildInput` and fails a response that echoes any of `secrets`.
 */
export interface RequestTransport {
  data: unknown;
  secrets: readonly string[];
}

/** The request input a handler built, and what it keeps for validating this run's result. */
export type BuiltInput<C> = { input: unknown; context: C } | { refused: RequestRefusal };

/** A checked result, as acceptance takes it: the output to store and its provenance. */
export interface ValidResult {
  output: Json;
  provenance: Provenance;
}

export interface InvalidResult {
  valid: false;
  code: 'invalid_output' | 'invalid_content';
  details: { errors: ValidationIssue[]; output: Json };
}

export type ResultCheck<V extends ValidResult> =
  (V & { valid: true }) | InvalidResult | { valid: false; code: 'internal' };

const invalidResultReason = 'The AI service returned a result that failed validation.';
export const failureReasons = {
  internal: 'The operation could not be completed.',
  timeout: 'The AI service did not finish in time.',
  ai_failed: 'The AI service could not complete this request.',
  invalid_output: invalidResultReason,
  invalid_content: invalidResultReason,
  retries_exhausted: 'The operation could not be completed after several attempts.',
};

/** The worker refused to send the request: its snapshot is gone or the request fails a check. */
export type RefusedRequest = RequestRefusal | 'snapshot_missing';

export type OperationFailure =
  | { code: 'internal' | 'timeout' | 'retries_exhausted' }
  | { code: 'internal'; refused: RefusedRequest }
  | { code: 'ai_failed'; details: { code: string; retryable: boolean; needs_input?: string[] } }
  | {
      code: 'invalid_output' | 'invalid_content';
      details: { errors: ValidationIssue[]; output: Json };
    };

export type AcceptedOperation = Pick<AiOperation, 'brandId' | 'id' | 'attempts' | 'type'>;

/** What the pipeline gives a handler inside the acceptance transaction. */
export interface AcceptContext {
  tx: Transaction;
  dependencies: Dependency[];
  /** D-19: compares every pinned revision with the current one through the registered resolvers. */
  isFresh(): Promise<boolean>;
  /** Stores the operation's one proposal, `available` when fresh and `stale` otherwise. */
  storeProposal(output: Json, provenance: Provenance, fresh: boolean): Promise<{ id: string }>;
  /** Marks a stored proposal as applied. */
  applyProposal(proposalId: string): Promise<void>;
}

/** The pure part of a handler: building the request and validating the result. */
export interface OperationContract<C = undefined, V extends ValidResult = ValidResult> {
  readonly types: readonly string[];
  /** Builds the request input before the envelope is checked; `transport` is `loadTransport`'s data. */
  buildInput(
    operation: OperationIdentity,
    snapshot: SnapshotContents,
    transport?: unknown,
  ): BuiltInput<C>;
  /** Checks the request once its envelope is valid. */
  checkRequest?(
    request: OperationRequest,
    snapshot: SnapshotContents,
    context: C,
  ): RequestRefusal | undefined;
  /** Validates a result whose envelope and identity the pipeline has already checked. */
  validate(
    result: OperationResult,
    request: OperationRequest,
    context: C | undefined,
    aiOperationId: string,
  ): ResultCheck<V>;
}

/** A handler: the contract plus its feature's acceptance and failure rules. */
export interface OperationHandler<
  C = undefined,
  V extends ValidResult = ValidResult,
  L = undefined,
> extends OperationContract<C, V> {
  /** Loads the run's transport data; `resumed` is true once the AI service has the request. */
  loadTransport?(
    operation: AiOperation,
    snapshot: SnapshotContents,
    resumed: boolean,
  ): Promise<RequestTransport>;
  /** Runs after the AI service accepted the request. */
  afterSubmit?(operation: AiOperation): Promise<unknown>;
  /** The worker may still accept a result fetched just before the operation was cancelled. */
  readonly acceptsLateCancelledResult?: boolean;
  /** Takes the feature's lock before the operation row, in the documented order. */
  lock?(operation: AcceptedOperation, result: V, context: AcceptContext): Promise<L>;
  /** Handles a result that arrives for a cancelled operation of the same attempt. */
  onCancelled?(operation: AcceptedOperation, result: V, context: AcceptContext): Promise<void>;
  /** True when a repeated result for a succeeded operation is ignored rather than rejected. */
  ignoresRepeatedResult?(result: V): boolean;
  /** Applies the result and stores the proposal. An issue fails the operation as invalid content. */
  accept(
    operation: AcceptedOperation,
    result: V,
    locked: L,
    context: AcceptContext,
  ): Promise<ValidationIssue | undefined>;
  /** Extra work when the operation fails, in the failure's transaction. */
  onFailed?(
    operation: AcceptedOperation,
    failure: OperationFailure,
    tx: Transaction,
  ): Promise<void>;
}

/** Any handler, as the registry holds it; method parameters keep it assignable. */
export type AnyOperationHandler = OperationHandler<unknown, ValidResult, unknown>;
export type AnyOperationContract = OperationContract<unknown>;

/** A handler's contract steps, delegated to its pure contract. */
export class ContractHandler<C, V extends ValidResult> {
  readonly types: readonly string[];

  constructor(private readonly contract: OperationContract<C, V>) {
    this.types = contract.types;
  }

  buildInput(operation: OperationIdentity, snapshot: SnapshotContents, transport?: unknown) {
    return this.contract.buildInput(operation, snapshot, transport);
  }

  checkRequest(request: OperationRequest, snapshot: SnapshotContents, context: C) {
    return this.contract.checkRequest?.(request, snapshot, context);
  }

  validate(
    result: OperationResult,
    request: OperationRequest,
    context: C | undefined,
    aiOperationId: string,
  ) {
    return this.contract.validate(result, request, context, aiOperationId);
  }
}

/** Looks up contracts or handlers by operation type; a type claimed twice is a startup error. */
export class OperationRegistry<T extends { readonly types: readonly string[] }> {
  private readonly byType = new Map<string, T>();

  constructor(entries: readonly T[]) {
    for (const entry of entries) {
      for (const type of entry.types) {
        if (this.byType.has(type)) throw new Error(`Two operation handlers claim ${type}`);
        this.byType.set(type, entry);
      }
    }
  }

  get(type: string): T | undefined {
    return this.byType.get(type);
  }

  /** Every registered operation type. */
  types(): string[] {
    return [...this.byType.keys()];
  }
}

export class OperationHandlerRegistry extends OperationRegistry<AnyOperationHandler> {}

/** The default acceptance: a fresh result is available, anything else is stale. */
export async function acceptProposal(
  _operation: AcceptedOperation,
  { output, provenance }: ValidResult,
  _locked: unknown,
  context: AcceptContext,
): Promise<ValidationIssue | undefined> {
  await context.storeProposal(output, provenance, await context.isFresh());
  return undefined;
}
