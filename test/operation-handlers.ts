import type { OperationRequest } from '@elcode-org/contracts';
import { FreshnessChecker } from '../src/ai-integration/freshness-checker.js';
import { echoHandler } from '../src/ai-integration/worker/echo.handler.js';
import {
  plainOperationHandlers,
  registeredHandlerClasses,
} from '../src/ai-integration/worker/worker.module.js';
import {
  buildOperationRequest as buildRequest,
  validateResult as checkResult,
} from '../src/ai-integration/worker/operation-contract.js';
import type { ResultEnvelope } from '../src/ai-integration/worker/operation-contract.js';
import {
  OperationHandlerRegistry,
  OperationRegistry,
} from '../src/ai-integration/worker/operation-handler.js';
import type {
  AnyOperationContract,
  OperationIdentity,
  SnapshotContents,
} from '../src/ai-integration/worker/operation-handler.js';
import type { AppConfig } from '../src/config/config.js';
import {
  CaptionFieldRewriteHandler,
  captionFieldRewriteContract,
  captionsHandler,
} from '../src/content/caption-operation.handler.js';
import { contextFreshness } from '../src/context/context-freshness.js';
import type { ContextRepository, FileRevisionForPosts } from '../src/context/context.repository.js';
import { brandFreshness } from '../src/db/brand-freshness.js';
import type { BrandsRepository } from '../src/db/brands.repository.js';
import {
  CutoutOperationHandler,
  cutoutContract,
  DesignAiOperationHandler,
  designEditContract,
  PosterTextOperationHandler,
  posterTextContract,
  VisualDraftOperationHandler,
  visualDraftContract,
} from '../src/designs/design-operation.handlers.js';
import type { VisualDraftResultsService } from '../src/designs/visual-draft-results.service.js';
import { ingestionFreshness } from '../src/ingestion/ingestion-freshness.js';
import {
  IngestionOperationHandler,
  ingestionContract,
} from '../src/ingestion/ingestion-operation.handler.js';
import type { IngestionProgressService } from '../src/ingestion/ingestion-progress.service.js';
import type { IngestionRepository } from '../src/ingestion/ingestion.repository.js';
import {
  ConflictDetectionOperationHandler,
  conflictDetectionContract,
} from '../src/knowledge/conflict-detection-operation.handler.js';
import type { ConflictsRepository } from '../src/knowledge/conflicts.repository.js';
import type { ConflictsService } from '../src/knowledge/conflicts.service.js';
import type { FollowUpGenerationService } from '../src/knowledge/follow-up-generation.service.js';
import {
  FollowUpOperationHandler,
  followUpContract,
} from '../src/knowledge/follow-up-operation.handler.js';
import { knowledgeFreshness } from '../src/knowledge/knowledge-freshness.js';
import {
  EmbeddingOperationHandler,
  embeddingContract,
} from '../src/retrieval/embedding-operation.handler.js';
import type { EmbeddingsRepository } from '../src/retrieval/embeddings.repository.js';
import type { StrategyAiResultsService } from '../src/strategy/strategy-ai-results.service.js';
import {
  StrategyAiOperationHandler,
  strategyAiContract,
} from '../src/strategy/strategy-ai-operation.handler.js';

/** Every operation contract, as the worker registers them. */
export const operationContracts = new OperationRegistry<AnyOperationContract>([
  echoHandler,
  captionsHandler,
  captionFieldRewriteContract(posterTextContract),
  visualDraftContract,
  designEditContract,
  cutoutContract,
  ingestionContract,
  conflictDetectionContract,
  followUpContract,
  strategyAiContract,
  embeddingContract,
]);

/**
 * Builds a request through the registered contract for the operation's type. `photos` and
 * `alreadySubmitted` are the photo transport the visual draft and cut-out handlers load.
 */
export function buildOperationRequest(
  operation: OperationIdentity,
  snapshot: SnapshotContents,
  photos: readonly FileRevisionForPosts[] = [],
  alreadySubmitted = false,
) {
  return buildRequest(operationContracts.get(operation.type), operation, snapshot, {
    photos,
    resumed: alreadySubmitted,
  });
}

/** Validates a result through the registered contract for the request's type. */
export function validateResult(
  envelope: ResultEnvelope,
  request: OperationRequest,
  aiOperationId: string,
  context?: unknown,
) {
  return checkResult(
    operationContracts.get(request.operation_type),
    envelope,
    request,
    aiOperationId,
    context,
  );
}

export function freshnessChecker(
  brands: BrandsRepository,
  ingestion: IngestionRepository,
  conflicts: ConflictsRepository,
  context: ContextRepository,
) {
  return new FreshnessChecker([
    brandFreshness(brands),
    ingestionFreshness(ingestion),
    knowledgeFreshness(conflicts),
    contextFreshness(context),
  ]);
}

/** Every operation handler, wired as the worker module wires them. */
export function operationHandlers(
  config: AppConfig,
  services: {
    ingestion: IngestionRepository;
    progress: IngestionProgressService;
    conflicts: ConflictsService;
    followUps: FollowUpGenerationService;
    strategy: StrategyAiResultsService;
    visuals: VisualDraftResultsService;
    context: ContextRepository;
    embeddings: EmbeddingsRepository;
  },
) {
  const { ingestion, progress, conflicts, followUps, strategy, visuals, context, embeddings } =
    services;
  const handlers = [
    new CaptionFieldRewriteHandler(new PosterTextOperationHandler(visuals)),
    new VisualDraftOperationHandler(visuals, context),
    new DesignAiOperationHandler(visuals),
    new CutoutOperationHandler(visuals, context),
    new IngestionOperationHandler(ingestion, progress, config),
    new ConflictDetectionOperationHandler(conflicts),
    new FollowUpOperationHandler(followUps),
    new StrategyAiOperationHandler(strategy),
    new EmbeddingOperationHandler(embeddings),
  ];
  assertSameHandlers(handlers.map(({ constructor }) => constructor));
  return new OperationHandlerRegistry([...plainOperationHandlers, ...handlers]);
}

/** The test wiring must build exactly the handler classes the worker module registers. */
export function assertSameHandlers(classes: readonly unknown[]) {
  const names = (list: readonly unknown[]) =>
    list.map((value) => (value as { name: string }).name).sort();
  const wired = names(classes);
  const registered = names(registeredHandlerClasses);
  if (wired.join() !== registered.join())
    throw new Error(
      `Test handlers ${wired.join(', ')} differ from the worker module's ${registered.join(', ')}`,
    );
}
