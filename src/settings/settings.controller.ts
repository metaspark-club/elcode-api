import { Body, Controller, Get, HttpCode, Put } from '@nestjs/common';
import { ApiError } from '../common/errors/api.error.js';
import { updateSettingsBody } from './settings.schemas.js';
import { SettingsService } from './settings.service.js';
@Controller('settings')
export class SettingsController {
  constructor(private readonly settings: SettingsService) {}
  @Get() get() {
    return this.settings.get();
  }
  @Put() @HttpCode(200) update(@Body() body: unknown) {
    const parsed = updateSettingsBody.safeParse(body);
    if (!parsed.success) throw new ApiError(400, 'BAD_REQUEST', 'Invalid settings');
    return this.settings.update(parsed.data);
  }
}
