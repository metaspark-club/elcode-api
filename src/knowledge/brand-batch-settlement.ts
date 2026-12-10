import { Injectable } from '@nestjs/common';
import type { Transaction } from '../db/db.js';
import type { BrandBatch } from '../ingestion/brand-batches.repository.js';
import type { BrandBatchSettledHandler } from '../ingestion/brand-batch-settler.js';
import { ConflictsService } from './conflicts.service.js';
import { FollowUpBatchesRepository } from './follow-up-batches.repository.js';

/**
 * A settled ingestion batch queues conflict detection for the brand and opens its follow-up batch,
 * in the settlement's savepoint. `FollowUpBatchSweep` generates the questions once that is quiet.
 */
@Injectable()
export class BrandBatchSettlement implements BrandBatchSettledHandler {
  constructor(
    private readonly conflicts: ConflictsService,
    private readonly followUpBatches: FollowUpBatchesRepository,
  ) {}

  async settled({ brandId, id, activityAt }: BrandBatch, tx: Transaction) {
    await this.conflicts.queueDetection(brandId, id, tx);
    await this.followUpBatches.schedule(brandId, tx, activityAt);
  }
}
