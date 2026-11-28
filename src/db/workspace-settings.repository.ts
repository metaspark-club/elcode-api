import { Inject, Injectable } from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';
import {
  PersistenceNotFoundError,
  RevisionConflictError,
} from '../common/errors/persistence.errors.js';
import { dateInTimeZone } from '../settings/workspace-settings.rules.js';
import type { WorkspaceTimeZone, CustomerAction } from '../settings/workspace-settings.rules.js';
import { DATABASE } from './db.js';
import type { Db, DbExecutor } from './db.js';
import { workspaceSettings } from './schema/workspace-settings.js';
export type WorkspaceSettingsRow = typeof workspaceSettings.$inferSelect;
@Injectable()
export class WorkspaceSettingsRepository {
  constructor(@Inject(DATABASE) private readonly db: Db) {}
  // The one workspace-wide row (D-32); not brand-owned, like the brand list (D-25).
  async get(db: DbExecutor = this.db): Promise<WorkspaceSettingsRow> {
    const [row] = await db
      .select()
      .from(workspaceSettings)
      .where(eq(workspaceSettings.id, 'workspace'));
    if (!row) throw new PersistenceNotFoundError();
    return row;
  }
  async update(
    expectedRevision: number,
    values: { timezone: WorkspaceTimeZone; defaultCustomerAction: CustomerAction },
    db: DbExecutor = this.db,
  ): Promise<WorkspaceSettingsRow> {
    const [row] = await db
      .update(workspaceSettings)
      .set({ ...values, revision: sql`${workspaceSettings.revision} + 1`, updatedAt: sql`now()` })
      .where(
        and(
          eq(workspaceSettings.id, 'workspace'),
          eq(workspaceSettings.revision, expectedRevision),
        ),
      )
      .returning();
    if (!row) throw new RevisionConflictError();
    return row;
  }
  async today(now: Date, db: DbExecutor = this.db): Promise<string> {
    return dateInTimeZone(now, (await this.get(db)).timezone);
  }
}
