import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { ApiError } from '../common/errors/api.error.js';
import { RevisionConflictError } from '../common/errors/persistence.errors.js';
import { WorkspaceSettingsRepository } from '../db/workspace-settings.repository.js';
import type { WorkspaceSettingsRow } from '../db/workspace-settings.repository.js';
import type { updateSettingsBody } from './settings.schemas.js';
import { workspaceTimeZones, customerActions } from './workspace-settings.rules.js';
import type { WorkspaceTimeZone, CustomerAction } from './workspace-settings.rules.js';
export interface PublicWorkspaceSettings {
  timezone: WorkspaceTimeZone;
  default_customer_action: CustomerAction;
  revision: number;
  updated_at: string;
}
@Injectable()
export class SettingsService {
  constructor(private readonly settings: WorkspaceSettingsRepository) {}
  async get(): Promise<PublicWorkspaceSettings> {
    return this.serialize(await this.settings.get());
  }
  async update(body: z.infer<typeof updateSettingsBody>): Promise<PublicWorkspaceSettings> {
    try {
      return this.serialize(
        await this.settings.update(body.expected_revision, {
          timezone: body.timezone,
          defaultCustomerAction: body.default_customer_action,
        }),
      );
    } catch (error) {
      if (error instanceof RevisionConflictError)
        throw new ApiError(
          409,
          'REVISION_CONFLICT',
          'The settings have changed since they were loaded.',
        );
      throw error;
    }
  }
  private serialize(row: WorkspaceSettingsRow): PublicWorkspaceSettings {
    return {
      timezone: z.enum(workspaceTimeZones).parse(row.timezone),
      default_customer_action: z.enum(customerActions).parse(row.defaultCustomerAction),
      revision: row.revision,
      updated_at: row.updatedAt.toISOString(),
    };
  }
}
