import { Body, Controller, Get, HttpCode, Put } from '@nestjs/common';
import { updateSettingsBody } from './settings.schemas.js';
import { SettingsService } from './settings.service.js';
import { badRequest, parse } from '../common/parse.js';
@Controller('settings')
export class SettingsController {
  constructor(private readonly settings: SettingsService) {}
  @Get() get() {
    return this.settings.get();
  }
  @Put() @HttpCode(200) update(@Body() body: unknown) {
    const parsed = parse(updateSettingsBody, body, badRequest('Invalid settings'));
    return this.settings.update(parsed);
  }
}
