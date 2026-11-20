import { Injectable } from '@nestjs/common';
import type { Transaction } from '../db/db.js';
import { aiOperationDiagnostics } from '../db/schema/ai-integration.js';

@Injectable()
export class OperationDiagnosticsRepository {
  async insert(
    brandId: string,
    data: Pick<typeof aiOperationDiagnostics.$inferInsert, 'operationId' | 'kind' | 'details'>,
    tx: Transaction,
  ) {
    await tx.insert(aiOperationDiagnostics).values({ ...data, brandId });
  }
}
