import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

/** Accepted X-Request-Id values; anything else is replaced with a UUID. */
export const REQUEST_ID_PATTERN = '^[A-Za-z0-9_-]{1,128}$';
const requestIdPattern = new RegExp(REQUEST_ID_PATTERN);

export function requestId(
  request: IncomingMessage & { id?: string | number | object },
  response: ServerResponse,
): string {
  if (typeof request.id === 'string') return request.id;
  const incoming = request.headers['x-request-id'];
  const id =
    typeof incoming === 'string' && requestIdPattern.test(incoming) ? incoming : randomUUID();
  response.setHeader('x-request-id', id);
  return id;
}
