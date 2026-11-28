import { Module } from '@nestjs/common';
import { DatabaseModule } from './database.module.js';
import { WorkspaceSettingsRepository } from './workspace-settings.repository.js';
@Module({
  imports: [DatabaseModule],
  providers: [WorkspaceSettingsRepository],
  exports: [WorkspaceSettingsRepository],
})
export class WorkspaceSettingsModule {}
