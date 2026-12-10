import { Inject, Injectable } from '@nestjs/common';
import type { Provenance } from '@elcode-org/contracts';
import { InvalidStateTransitionError } from '../../common/errors/persistence.errors.js';
import { isUniqueViolation } from '../../db/database-error.js';
import { DATABASE } from '../../db/db.js';
import type { Db, Transaction } from '../../db/db.js';
import { AiOperationsRepository } from '../ai-operations.repository.js';
import { FreshnessChecker } from '../freshness-checker.js';
import type { Dependency, Json } from '../input-hash.js';
import { OperationDiagnosticsRepository } from '../operation-diagnostics.repository.js';
import { ProposalsRepository } from '../proposals.repository.js';
import { acceptProposal, failureReasons, OperationHandlerRegistry } from './operation-handler.js';
import type {
  AcceptContext,
  AcceptedOperation,
  OperationFailure,
  ValidResult,
} from './operation-handler.js';

export { failureReasons } from './operation-handler.js';
export type { RefusedRequest } from './operation-handler.js';

@Injectable()
export class OperationResultsService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    private readonly operations: AiOperationsRepository,
    private readonly proposals: ProposalsRepository,
    private readonly diagnostics: OperationDiagnosticsRepository,
    private readonly freshness: FreshnessChecker,
    private readonly handlers: OperationHandlerRegistry,
  ) {}

  async accept(operation: AcceptedOperation, dependencies: Dependency[], result: ValidResult) {
    const { brandId, id, attempts } = operation;
    const handler = this.handlers.get(operation.type);
    try {
      await this.db.transaction(async (tx) => {
        const context = this.acceptContext(brandId, id, dependencies, tx);
        // D-45 lock order: the handler's feature lock, then the operation row.
        const locked = await handler?.lock?.(operation, result, context);
        const current = await this.operations.getForUpdate(brandId, id, tx);
        if (current?.state === 'cancelled') {
          if (current.attempts === attempts)
            await handler?.onCancelled?.(operation, result, context);
          return;
        }
        if (current?.state === 'succeeded' && handler?.ignoresRepeatedResult?.(result)) return;
        if (current?.state !== 'running' || current.attempts !== attempts)
          throw new InvalidStateTransitionError();
        const issue = handler
          ? await handler.accept(operation, result, locked, context)
          : await acceptProposal(operation, result, locked, context);
        if (issue) {
          await this.fail(
            operation,
            { code: 'invalid_content', details: { errors: [issue], output: result.output } },
            tx,
          );
          return;
        }
        await this.operations.transition(
          brandId,
          id,
          'running',
          'succeeded',
          { expectedAttempts: attempts },
          tx,
        );
      });
    } catch (error) {
      // The transaction has rolled back: a competing accept already stored the sole proposal.
      if (!isUniqueViolation(error, 'ai_proposals_operation_id_unique')) throw error;
    }
  }

  private acceptContext(
    brandId: string,
    operationId: string,
    dependencies: Dependency[],
    tx: Transaction,
  ): AcceptContext {
    return {
      tx,
      dependencies,
      isFresh: () => this.freshness.isFresh(brandId, dependencies, tx),
      storeProposal: (output, provenance, fresh) =>
        this.storeProposal(brandId, operationId, output, provenance, fresh, tx),
      applyProposal: async (proposalId) => {
        await this.proposals.transition(brandId, proposalId, 'available', 'applied', tx);
      },
    };
  }

  private storeProposal(
    brandId: string,
    operationId: string,
    output: Json,
    provenance: Provenance,
    fresh: boolean,
    tx: Transaction,
  ) {
    return this.proposals.insert(
      brandId,
      {
        operationId,
        output,
        state: fresh ? 'available' : 'stale',
        provenance: {
          promptVersion: provenance.prompt_version,
          modelVersion: provenance.model,
          pipelineVersion: provenance.pipeline_version,
        },
      },
      tx,
    );
  }

  fail(operation: AcceptedOperation, failure: OperationFailure, tx?: Transaction) {
    const { brandId, id, attempts, type } = operation;
    const recordFailure = async (tx: Transaction) => {
      await this.operations.transition(
        brandId,
        id,
        'running',
        'failed',
        {
          failureCode: failure.code,
          failureReason: failureReasons[failure.code],
          expectedAttempts: attempts,
        },
        tx,
      );
      await this.handlers.get(type)?.onFailed?.(operation, failure, tx);
      if ('refused' in failure) {
        await this.diagnostics.insert(
          brandId,
          { operationId: id, kind: 'invalid_request', details: { reason: failure.refused } },
          tx,
        );
      }
      if ('details' in failure) {
        // Materialize the diagnostic as JSON using only the allowed fields.
        const details =
          'errors' in failure.details
            ? {
                errors: failure.details.errors.map(({ path, message, keyword }) => ({
                  path,
                  message,
                  keyword,
                })),
                output: failure.details.output,
              }
            : failure.details;
        await this.diagnostics.insert(
          brandId,
          { operationId: id, kind: failure.code, details },
          tx,
        );
      }
    };
    return tx ? recordFailure(tx) : this.db.transaction(recordFailure);
  }
}
