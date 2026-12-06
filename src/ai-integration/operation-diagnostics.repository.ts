import { Injectable } from '@nestjs/common';
import { and, asc, eq } from 'drizzle-orm';
import type { DbExecutor } from '../db/db.js';
import { aiOperationDiagnostics } from '../db/schema/ai-integration.js';

@Injectable()
export class OperationDiagnosticsRepository {
  listForOperation(brandId: string, operationId: string, db: DbExecutor) {
    return db
      .select()
      .from(aiOperationDiagnostics)
      .where(
        and(
          eq(aiOperationDiagnostics.brandId, brandId),
          eq(aiOperationDiagnostics.operationId, operationId),
        ),
      )
      .orderBy(asc(aiOperationDiagnostics.createdAt));
  }

  async insert(
    brandId: string,
    data: Pick<typeof aiOperationDiagnostics.$inferInsert, 'operationId' | 'kind' | 'details'>,
    tx: DbExecutor,
  ) {
    await tx.insert(aiOperationDiagnostics).values({ ...data, brandId });
  }
}
