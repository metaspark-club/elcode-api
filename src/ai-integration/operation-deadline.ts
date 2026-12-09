import type { AppConfig } from '../config/config.js';

/** The deadline of an operation created now: `OPERATION_DEADLINE_MS` from this moment (D-18). */
export function deadlineFromNow(config: Pick<AppConfig, 'OPERATION_DEADLINE_MS'>): Date {
  return new Date(Date.now() + config.OPERATION_DEADLINE_MS);
}
