export const MAX_OPERATION_ATTEMPTS = 5;
export const INITIAL_TRANSPORT_BACKOFF_MS = 1000;

export function nextTransportBackoff(delay: number) {
  return Math.min(delay * 2, 30_000);
}

export function transientBackoff(attempts: number) {
  return Math.min(2000 * 2 ** (attempts - 1), 60_000);
}

/** attempts is the number of runs already started; this ID addresses the next run. */
export function operationJobId(operationId: string, attempts: number) {
  return `${operationId}-${String(attempts + 1)}`;
}
