import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';
import { HealthService } from './health.service.js';
import type { ReadinessReport } from './health.service.js';

export class ReadinessUnavailableError extends ServiceUnavailableException {
  constructor(readonly report: ReadinessReport) {
    super('Dependencies are unavailable');
  }
}

@Controller('health')
export class HealthController {
  constructor(private readonly health: HealthService) {}

  @Get(['', 'live'])
  liveness(): { status: 'ok' } {
    return { status: 'ok' };
  }

  @Get('ready')
  async readiness(): Promise<ReadinessReport> {
    const report = await this.health.readiness();
    if (report.status !== 'ok') throw new ReadinessUnavailableError(report);
    return report;
  }
}
