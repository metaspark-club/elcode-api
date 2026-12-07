import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { and, eq, inArray, lte, sql } from 'drizzle-orm';
import { DATABASE } from '../db/db.js';
import type { Db, Transaction } from '../db/db.js';
import { designRenders, designVersions } from '../db/schema/designs.js';

export const RENDER_TIMEOUT_MS = 60_000;
const MAX_ATTEMPTS = 3;

const jobFields = {
  versionId: designRenders.versionId,
  generation: designRenders.generation,
  attempts: designRenders.attempts,
};
export type DesignRenderJob = Pick<typeof designRenders.$inferSelect, keyof typeof jobFields>;
type VersionScope = Pick<typeof designVersions.$inferSelect, 'id' | 'brandId' | 'postId'>;
type RenderOutput = { s3Key: string; width: number; height: number; sha256: string };

const now = sql`now()`;

@Injectable()
export class DesignRendersRepository {
  constructor(@Inject(DATABASE) private readonly db: Db) {}

  async enqueue(version: VersionScope, tx: Transaction) {
    const [row] = await tx
      .insert(designRenders)
      .values({ versionId: version.id, brandId: version.brandId, postId: version.postId })
      .returning();
    return row;
  }

  async retry(version: VersionScope) {
    const [row] = await this.db
      .update(designRenders)
      .set({
        state: 'queued',
        attempts: 0,
        generation: randomUUID(),
        failure: null,
        dispatchAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(designRenders.versionId, version.id),
          eq(designRenders.brandId, version.brandId),
          eq(designRenders.postId, version.postId),
          eq(designRenders.state, 'failed'),
        ),
      )
      .returning();
    return row;
  }

  /** A queued row stays dispatchable until a worker claims it, even if Redis loses the job. */
  reserveDispatch() {
    return this.db.transaction(async (tx) => {
      await tx
        .update(designRenders)
        .set({
          state: sql`case when ${designRenders.attempts} >= ${MAX_ATTEMPTS}
                     then 'failed'::design_render_state else 'queued'::design_render_state end`,
          failure: 'The render worker stopped before completing the attempt.',
          leaseUntil: null,
          dispatchAt: now,
          updatedAt: now,
        })
        .where(and(eq(designRenders.state, 'running'), lte(designRenders.leaseUntil, now)));
      const rows = await tx
        .select(jobFields)
        .from(designRenders)
        .where(and(eq(designRenders.state, 'queued'), lte(designRenders.dispatchAt, now)))
        .orderBy(designRenders.dispatchAt, designRenders.versionId)
        .limit(20)
        .for('update', { skipLocked: true });
      if (rows.length) {
        await tx
          .update(designRenders)
          .set({ dispatchAt: sql`now() + interval '10 seconds'` })
          .where(
            inArray(
              designRenders.versionId,
              rows.map(({ versionId }) => versionId),
            ),
          );
      }
      return rows;
    });
  }

  claim(job: DesignRenderJob) {
    return this.db.transaction(async (tx) => {
      const [claimed] = await tx
        .update(designRenders)
        .set({
          state: 'running',
          attempts: job.attempts + 1,
          failure: null,
          leaseUntil: sql`now() + (${RENDER_TIMEOUT_MS + 15_000} * interval '1 millisecond')`,
          updatedAt: now,
        })
        .where(and(this.scope(job), eq(designRenders.state, 'queued')))
        .returning({ versionId: designRenders.versionId });
      if (!claimed) return;
      const [version] = await tx
        .select()
        .from(designVersions)
        .where(eq(designVersions.id, claimed.versionId));
      return version;
    });
  }

  finish(job: DesignRenderJob, result: RenderOutput | { failure: string }) {
    const attempts = job.attempts + 1;
    return this.db
      .update(designRenders)
      .set({
        ...result,
        state: 's3Key' in result ? 'succeeded' : attempts < MAX_ATTEMPTS ? 'queued' : 'failed',
        dispatchAt: sql`now() + (${attempts} * interval '1 second')`,
        leaseUntil: null,
        updatedAt: now,
      })
      .where(
        and(
          this.scope({ ...job, attempts }),
          eq(designRenders.state, 'running'),
          sql`${designRenders.leaseUntil} > now()`,
        ),
      );
  }

  private scope(job: DesignRenderJob) {
    return and(
      eq(designRenders.versionId, job.versionId),
      eq(designRenders.generation, job.generation),
      eq(designRenders.attempts, job.attempts),
    );
  }
}
