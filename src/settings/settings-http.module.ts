import { Module } from '@nestjs/common';
import { WorkspaceSettingsModule } from '../db/workspace-settings.module.js';
import { SettingsController } from './settings.controller.js';
import { SettingsService } from './settings.service.js';
@Module({
  imports: [WorkspaceSettingsModule],
  controllers: [SettingsController],
  providers: [SettingsService],
})
export class SettingsHttpModule {}
