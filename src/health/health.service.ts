import { Inject, Injectable } from '@nestjs/common';

export interface HealthChecks {
  postgres(): Promise<void>;
  redis(): Promise<void>;
  s3(): Promise<void>;
}

export const HEALTH_CHECKS = Symbol('HEALTH_CHECKS');
export const READINESS_TIMEOUT_MS = 2000;
type DependencyStatus = 'up' | 'down';
export interface ReadinessReport {
  status: 'ok' | 'not_ready';
  dependencies: { postgres: DependencyStatus; redis: DependencyStatus; s3: DependencyStatus };
}

async function status(check: () => Promise<void>): Promise<DependencyStatus> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.resolve().then(check),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error('Readiness timeout'));
        }, READINESS_TIMEOUT_MS);
      }),
    ]);
    return 'up';
  } catch {
    return 'down';
  } finally {
    clearTimeout(timer);
  }
}

@Injectable()
export class HealthService {
  constructor(@Inject(HEALTH_CHECKS) private readonly checks: HealthChecks) {}

  async readiness(): Promise<ReadinessReport> {
    const [postgres, redis, s3] = await Promise.all([
      status(() => this.checks.postgres()),
      status(() => this.checks.redis()),
      status(() => this.checks.s3()),
    ]);
    return {
      status: [postgres, redis, s3].every((value) => value === 'up') ? 'ok' : 'not_ready',
      dependencies: { postgres, redis, s3 },
    };
  }
}
