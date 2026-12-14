import { Inject, Injectable } from '@nestjs/common';
import type { OperationUsageEntry } from '@elcode-org/contracts';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { DATABASE } from '../db/db.js';
import type { Db, DbExecutor } from '../db/db.js';
import { aiOperations, aiOperationUsage } from '../db/schema/ai-integration.js';

@Injectable()
export class OperationUsageRepository {
  constructor(@Inject(DATABASE) private readonly db: Db) {}

  /**
   * Saves an operation's reported usage once (D-49). The first report wins: a repeated status,
   * a cancel reply after a finished status, or a second worker changes nothing.
   */
  record(brandId: string, operationId: string, durationMs: number, entries: OperationUsageEntry[]) {
    return this.db.transaction(async (tx) => {
      const [claimed] = await tx
        .update(aiOperations)
        .set({ aiDurationMs: durationMs })
        .where(
          and(
            eq(aiOperations.brandId, brandId),
            eq(aiOperations.id, operationId),
            isNull(aiOperations.aiDurationMs),
          ),
        )
        .returning({ id: aiOperations.id });
      if (!claimed || entries.length === 0) return Boolean(claimed);
      await tx.insert(aiOperationUsage).values(
        entries.map((entry) => ({
          brandId,
          operationId,
          kind: entry.kind,
          model: entry.model,
          requests: entry.requests,
          unpricedRequests: entry.unpriced_requests,
          inputTokens: entry.input_tokens,
          outputTokens: entry.output_tokens,
          cost: entry.cost,
          currency: entry.currency,
        })),
      );
      return true;
    });
  }

  listForOperations(brandId: string, operationIds: readonly string[], db: DbExecutor = this.db) {
    if (operationIds.length === 0) return Promise.resolve([]);
    return db
      .select()
      .from(aiOperationUsage)
      .where(
        and(
          eq(aiOperationUsage.brandId, brandId),
          inArray(aiOperationUsage.operationId, [...operationIds]),
        ),
      );
  }
}
