import { readFileSync } from 'node:fs';
import { fixtures } from '@elcode-org/contracts';
import type { DesignDocument, OperationRequest, OperationResult } from '@elcode-org/contracts';
import { FreshnessChecker } from '../src/ai-integration/freshness-checker.js';
import type { AiOperationsRepository } from '../src/ai-integration/ai-operations.repository.js';
import type { OperationDiagnosticsRepository } from '../src/ai-integration/operation-diagnostics.repository.js';
import type { ProposalsRepository } from '../src/ai-integration/proposals.repository.js';
import { echoHandler } from '../src/ai-integration/worker/echo.handler.js';
import {
  buildOperationRequest as buildRequest,
  validateResult as checkResult,
  validateResultEnvelope,
} from '../src/ai-integration/worker/operation-contract.js';
import { OperationHandlerRegistry } from '../src/ai-integration/worker/operation-handler.js';
import type {
  AnyOperationContract,
  AnyOperationHandler,
  ValidResult,
} from '../src/ai-integration/worker/operation-handler.js';
import { OperationResultsService } from '../src/ai-integration/worker/operation-results.service.js';
import {
  CaptionFieldRewriteHandler,
  captionFieldRewriteContract,
} from '../src/content/caption-operation.handler.js';
import type { RewriteValidResult } from '../src/content/caption-operation.handler.js';
import type { OperationType } from '../src/ai-integration/operation-types.js';
import type { Db, Transaction } from '../src/db/db.js';
import { designEditContract } from '../src/designs/design-operation.handlers.js';
import type { FollowUpGenerationService } from '../src/knowledge/follow-up-generation.service.js';
import { FollowUpOperationHandler } from '../src/knowledge/follow-up-operation.handler.js';
import { designDocument } from './design-fixtures.js';
import { registeredHandlerClasses } from '../src/ai-integration/worker/worker.module.js';
import type { AppConfig } from '../src/config/config.js';
import {
  assertSameHandlers,
  buildOperationRequest,
  operationContracts,
  operationHandlers,
} from './operation-handlers.js';

const { jest } = import.meta;
const brandId = '019a8f00-0000-7000-8000-000000000001';
const snapshotId = '019a8f00-0000-7000-8000-000000000004';
const operation = (type: OperationType) => ({
  brandId,
  type,
  requestId: '019a8f00-0000-7000-8000-000000000003',
  snapshotId,
  inputHash: 'a'.repeat(64),
});
const provenance = { prompt_version: null, model: null, pipeline_version: 'test' };
const rewriteType = 'content.rewrite_caption_field' satisfies OperationType;
const captionInput = fixtures['content-rewrite-caption-field-input']?.valid['happy-path'];
const layerInput = fixtures['content-rewrite-caption-field-input']?.valid['poster-layer'];

function resultFor(request: OperationRequest, output: unknown): OperationResult {
  return {
    schema_version: 2,
    operation_id: 'ai-test',
    request_id: request.request_id,
    brand_id: request.brand_id,
    snapshot_id: request.snapshot_id,
    input_hash: request.input_hash,
    operation_type: request.operation_type,
    output,
    provenance,
  } as OperationResult;
}

describe('operation handler registry (D-45)', () => {
  it('finds the handler for each type it owns and refuses a type claimed twice', () => {
    const other = { ...echoHandler, types: ['content.generate_captions', 'system.echo'] };
    const registry = new OperationHandlerRegistry([echoHandler]);
    expect(registry.get('system.echo')).toBe(echoHandler);
    expect(registry.get('content.generate_captions')).toBeUndefined();
    expect(() => new OperationHandlerRegistry([echoHandler, other])).toThrow(
      'Two operation handlers claim system.echo',
    );
    expect(operationContracts.get(rewriteType)?.types).toEqual([rewriteType]);
  });

  it('sends a type with no handler as its raw input and fails its result as internal', () => {
    const snapshot = { input: { message: 'raw' }, dependsOn: [] };
    const built = buildRequest(undefined, operation('system.echo'), snapshot);
    if (!('request' in built)) throw new Error('Expected a request');
    expect(built.request.input).toEqual({ message: 'raw' });
    const envelope = validateResultEnvelope(resultFor(built.request, { message: 'raw' }));
    expect(checkResult(undefined, envelope, built.request, 'ai-test')).toEqual({
      valid: false,
      code: 'internal',
    });
  });
});

describe('one handler list (D-45)', () => {
  it('builds the test handlers from the classes the worker module registers', () => {
    expect(() => {
      assertSameHandlers(registeredHandlerClasses);
    }).not.toThrow();
    expect(() => {
      assertSameHandlers(registeredHandlerClasses.slice(1));
    }).toThrow(/differ/);
  });

  it('registers the same operation types for the contracts and the handlers', () => {
    const handlers = operationHandlers({} as AppConfig, {} as never);
    expect(operationContracts.types().sort()).toEqual(handlers.types().sort());
  });
});

describe('content.rewrite_caption_field dispatch', () => {
  function fakeLayer() {
    const calls: string[] = [];
    const layer: AnyOperationHandler = {
      types: [rewriteType],
      buildInput: (_operation, snapshot) => {
        calls.push('build');
        return { input: snapshot.input, context: 'layer-context' };
      },
      checkRequest: () => {
        calls.push('check');
        return undefined;
      },
      validate: (result) => {
        calls.push('validate');
        return {
          valid: true,
          output: {},
          provenance: result.provenance,
          designAiResult: { generatedAssets: [] },
        };
      },
      lock: () => {
        calls.push('lock');
        return Promise.resolve('post-lock');
      },
      ignoresRepeatedResult: () => true,
      accept: (_operation, _result, locked) => {
        calls.push(`accept:${String(locked)}`);
        return Promise.resolve(undefined);
      },
    };
    return { calls, layer };
  }

  it('hands every step of a poster-text rewrite to the layer handler', async () => {
    const { calls, layer } = fakeLayer();
    const handler = new CaptionFieldRewriteHandler(layer);
    const snapshot = { input: layerInput as never, dependsOn: [] };
    const built = buildRequest(handler, operation(rewriteType), snapshot);
    if (!('request' in built)) throw new Error('Expected a request');
    expect(built.context).toBe('layer-context');
    const checked = handler.validate(
      resultFor(built.request, {}),
      built.request,
      built.context,
      'ai-test',
    );
    if (!checked.valid) throw new Error('Expected a valid result');
    expect(checked.rewriteTarget).toBe('layer');
    const context = { storeProposal: jest.fn(), isFresh: jest.fn() };
    const accepted = { brandId, id: 'op', attempts: 1, type: rewriteType as OperationType };
    const locked = await handler.lock(accepted, checked, context as never);
    expect(handler.ignoresRepeatedResult(checked)).toBe(true);
    await handler.accept(accepted, checked, locked, context as never);
    expect(calls).toEqual(['build', 'check', 'validate', 'lock', 'accept:post-lock']);
    expect(context.storeProposal).not.toHaveBeenCalled();
  });

  it('keeps a caption rewrite away from the layer handler and its post lock', async () => {
    const { calls, layer } = fakeLayer();
    const handler = new CaptionFieldRewriteHandler(layer);
    const snapshot = { input: captionInput as never, dependsOn: [] };
    const built = buildRequest(handler, operation(rewriteType), snapshot);
    expect(built).toHaveProperty('request');
    const caption: RewriteValidResult = {
      output: { options: [] },
      provenance,
      rewriteTarget: 'caption',
    };
    const context = {
      isFresh: jest.fn(() => Promise.resolve(true)),
      storeProposal: jest.fn(() => Promise.resolve({ id: 'proposal' })),
    };
    const accepted = { brandId, id: 'op', attempts: 1, type: rewriteType as OperationType };
    expect(await handler.lock(accepted, caption, context as never)).toBeUndefined();
    expect(handler.ignoresRepeatedResult(caption)).toBe(false);
    await handler.accept(accepted, caption, undefined, context as never);
    expect(calls).toEqual([]);
    expect(context.storeProposal).toHaveBeenCalledWith({ options: [] }, provenance, true);
  });

  it('refuses a caption rewrite that pins a design revision', () => {
    const designPin = { record_type: 'design_revision', record_id: snapshotId, revision: 1 };
    const snapshot = { input: captionInput as never, dependsOn: [designPin] };
    expect(buildOperationRequest(operation(rewriteType), snapshot)).toEqual({
      refused: 'input_invalid',
    });
    const contract = captionFieldRewriteContract(fakeLayer().layer) as AnyOperationContract;
    expect(buildRequest(contract, operation(rewriteType), { ...snapshot, dependsOn: [] })).toEqual(
      expect.objectContaining({ request: expect.any(Object) as unknown }),
    );
  });
});

describe('comment edit context', () => {
  const design: DesignDocument = designDocument();
  const input = {
    ...(fixtures['content-interpret-feedback-input']?.valid['happy-path'] as object),
    design_document: design,
  };

  it('keeps the full design for validation and sends only its summary', () => {
    const built = designEditContract.buildInput(operation('content.interpret_feedback'), {
      input: input as never,
      dependsOn: [],
    });
    if ('refused' in built) throw new Error('Expected an input');
    expect(built.context).toBe(design);
    expect(built.input).not.toHaveProperty('design_document');
    expect(built.input).toHaveProperty('design_summary');
  });

  it('fails a comment result as internal when the run lost its context', () => {
    const request = {
      ...(fixtures['operation-request']?.valid['system-echo'] as OperationRequest),
      operation_type: 'content.interpret_feedback',
    } as OperationRequest;
    const output = fixtures['content-interpret-feedback-output']?.valid['happy-path'];
    expect(
      designEditContract.validate(resultFor(request, output), request, undefined, 'ai-test'),
    ).toEqual({ valid: false, code: 'internal' });
  });
});

describe('freshness resolvers registered by feature modules', () => {
  const tx = {} as unknown as Transaction;
  const current = (revision: number) => () => Promise.resolve(revision);

  it('checks every pin through its registered resolver, and an unregistered type is stale', async () => {
    const checker = new FreshnessChecker([{ brand: current(2) }, { fact: current(5) }]);
    const pin = (record_type: string, revision: number) => ({
      record_type,
      record_id: brandId,
      revision,
    });
    expect(await checker.isFresh(brandId, [pin('brand', 2), pin('fact', 5)], tx)).toBe(true);
    expect(await checker.isFresh(brandId, [pin('brand', 1)], tx)).toBe(false);
    expect(await checker.isFresh(brandId, [pin('evidence', 1)], tx)).toBe(false);
  });

  it('refuses a record type registered twice', () => {
    expect(() => new FreshnessChecker([{ brand: current(1) }, { brand: current(1) }])).toThrow(
      'Two freshness resolvers registered for brand',
    );
  });
});

describe('acceptance', () => {
  const accepted = {
    brandId,
    id: 'op',
    attempts: 1,
    type: 'content.interpret_feedback' as OperationType,
  };
  const result: ValidResult = { output: {}, provenance };

  function service(
    handler: AnyOperationHandler,
    transaction: (work: (tx: Transaction) => Promise<unknown>) => Promise<unknown>,
  ) {
    const order: string[] = [];
    const operations = {
      getForUpdate: jest.fn(() => {
        order.push('operation row');
        return Promise.resolve({ ...accepted, state: 'running' });
      }),
      transition: jest.fn(() => Promise.resolve()),
    };
    const results = new OperationResultsService(
      { transaction } as unknown as Db,
      operations as unknown as AiOperationsRepository,
      {
        insert: jest.fn(() => Promise.resolve({ id: 'proposal' })),
      } as unknown as ProposalsRepository,
      {} as unknown as OperationDiagnosticsRepository,
      new FreshnessChecker([]),
      new OperationHandlerRegistry([handler]),
    );
    return { order, operations, results };
  }

  it("takes the handler's lock before the operation row and passes it to accept", async () => {
    let run: ReturnType<typeof service> | undefined = undefined;
    const handler: AnyOperationHandler = {
      types: [accepted.type],
      buildInput: () => ({ input: {}, context: undefined }),
      validate: () => ({ valid: false, code: 'internal' }),
      lock: () => {
        run?.order.push('post');
        return Promise.resolve('run');
      },
      accept: (_operation, _result, locked) => {
        run?.order.push(`accept:${String(locked)}`);
        return Promise.resolve(undefined);
      },
    };
    run = service(handler, (work) => work({} as unknown as Transaction));
    await run.results.accept(accepted, [], result);
    expect(run.order).toEqual(['post', 'operation row', 'accept:run']);
  });

  it('takes the brand strategy lock for follow-up questions before the operation row', async () => {
    let run: ReturnType<typeof service> | undefined = undefined;
    const followUps = {
      lock: jest.fn(() => {
        run?.order.push('brand');
        return Promise.resolve(true);
      }),
      accept: jest.fn((locked: boolean) => {
        run?.order.push(`accept:${String(locked)}`);
        return Promise.resolve({ questions: [] });
      }),
    };
    const handler = new FollowUpOperationHandler(followUps as unknown as FollowUpGenerationService);
    run = service(handler, (work) => work({} as unknown as Transaction));
    await run.results.accept({ ...accepted, type: 'ingestion.generate_questions' }, [], {
      ...result,
      followUpResult: { questions: [] },
    } as ValidResult);
    expect(run.order).toEqual(['brand', 'operation row', 'accept:true']);
  });

  it('swallows only a duplicate proposal, also inside a cause chain', async () => {
    const violation = (constraint: string) =>
      Object.assign(new Error('unique violation'), { code: '23505', constraint });
    const duplicate = violation('ai_proposals_operation_id_unique');
    const other = violation('ai_operations_request_id_unique');
    const failing = (error: Error) => service(echoHandler, () => Promise.reject(error)).results;
    await expect(failing(duplicate).accept(accepted, [], result)).resolves.toBeUndefined();
    await expect(
      failing(new Error('wrapped', { cause: duplicate })).accept(accepted, [], result),
    ).resolves.toBeUndefined();
    await expect(failing(other).accept(accepted, [], result)).rejects.toBe(other);
  });
});

describe('pipeline layering (D-45)', () => {
  const pipelineFiles = [
    'src/ai-integration/worker/operation-contract.ts',
    'src/ai-integration/worker/operation-handler.ts',
    'src/ai-integration/worker/operation-results.service.ts',
    'src/ai-integration/worker/operation-job.processor.ts',
    'src/ai-integration/worker/operation-recovery.service.ts',
    'src/ai-integration/freshness-checker.ts',
  ];

  it.each(pipelineFiles)('%s imports no feature module', (file) => {
    const source = readFileSync(file, 'utf8');
    expect(source).not.toMatch(
      /from '(?:\.\.\/)+(?:content|designs|ingestion|knowledge|strategy|context)\//,
    );
  });
});
