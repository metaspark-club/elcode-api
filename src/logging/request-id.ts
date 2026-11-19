import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

export function requestId(
  request: IncomingMessage & { id?: string | number | object },
  response: ServerResponse,
): string {
  if (typeof request.id === 'string') return request.id;
  const incoming = request.headers['x-request-id'];
  const id =
    typeof incoming === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(incoming)
      ? incoming
      : randomUUID();
  response.setHeader('x-request-id', id);
  return id;
}
