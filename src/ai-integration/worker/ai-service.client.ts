import { Inject, Injectable } from '@nestjs/common';
import { validate } from '@elcode-org/contracts';
import type {
  ErrorInfo,
  OperationRequest,
  OperationStatus,
  OperationSubmission,
} from '@elcode-org/contracts';
import { AI_SECRET_HEADER } from '../../common/ai-service-auth.js';
import { APP_CONFIG } from '../../config/config.js';
import type { AppConfig } from '../../config/config.js';
import { validateResultEnvelope } from './operation-contract.js';

const CALL_TIMEOUT_MS = 10_000;

/** Extra client argument naming a `content.*` operation, so its calls reach the content service. */
export const contentRoute = (type: string): [] | [string] =>
  type.startsWith('content.') ? [type] : [];

export class AiServiceError extends Error {
  constructor(
    readonly code: string,
    readonly retryable: boolean,
    readonly status: number,
    readonly details?: unknown,
  ) {
    super('AI service returned an error');
    this.name = 'AiServiceError';
  }
}

export class AiTransportError extends Error {
  constructor(readonly code: 'transport_error' | 'invalid_response') {
    super('AI service response was unavailable or invalid');
    this.name = 'AiTransportError';
  }
}

type Responses = {
  'operation-submission': OperationSubmission;
  'operation-status': OperationStatus;
};

function checkedResponse<Schema extends keyof Responses>(
  schema: Schema,
  body: unknown,
): Responses[Schema] {
  if (!validate(schema, body).valid) throw new AiTransportError('invalid_response');
  return body as Responses[Schema];
}

@Injectable()
export class AiServiceClient {
  constructor(
    @Inject(APP_CONFIG)
    private readonly config: Pick<
      AppConfig,
      'AI_SERVICE_URL' | 'AI_SHARED_SECRET' | 'CONTENT_AI_SERVICE_URL'
    >,
  ) {}

  async submit(operation: OperationRequest, shutdown?: AbortSignal) {
    const body = await this.request(
      operation.operation_type,
      '/v1/operations',
      'POST',
      shutdown,
      operation,
    );
    return checkedResponse('operation-submission', body);
  }

  async status(id: string, shutdown?: AbortSignal, type = 'system.echo') {
    const body = await this.request(
      type,
      `/v1/operations/${encodeURIComponent(id)}`,
      'GET',
      shutdown,
    );
    return checkedResponse('operation-status', body);
  }

  async result(id: string, shutdown?: AbortSignal, type = 'system.echo') {
    const body = await this.request(
      type,
      `/v1/operations/${encodeURIComponent(id)}/result`,
      'GET',
      shutdown,
    );
    return validateResultEnvelope(body);
  }

  async cancel(id: string, shutdown?: AbortSignal, type = 'system.echo') {
    const body = await this.request(
      type,
      `/v1/operations/${encodeURIComponent(id)}/cancel`,
      'POST',
      shutdown,
    );
    return checkedResponse('operation-status', body);
  }

  private async request(
    type: string,
    path: string,
    method: 'GET' | 'POST',
    shutdown?: AbortSignal,
    operation?: OperationRequest,
  ) {
    shutdown?.throwIfAborted();
    const timeout = AbortSignal.timeout(CALL_TIMEOUT_MS);
    const base =
      (type.startsWith('content.') ? this.config.CONTENT_AI_SERVICE_URL : undefined) ??
      this.config.AI_SERVICE_URL;
    let response: Response;
    try {
      response = await fetch(serviceUrl(base, path), {
        method,
        redirect: 'manual',
        headers: {
          [AI_SECRET_HEADER]: this.config.AI_SHARED_SECRET,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: operation ? JSON.stringify(operation) : undefined,
        signal: shutdown ? AbortSignal.any([shutdown, timeout]) : timeout,
      });
    } catch {
      shutdown?.throwIfAborted();
      throw new AiTransportError('transport_error');
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      shutdown?.throwIfAborted();
      throw new AiTransportError('invalid_response');
    }
    if (response.ok) return body;
    if (!validate('error', body).valid) throw new AiTransportError('invalid_response');
    const { code, retryable, details } = body as ErrorInfo;
    throw new AiServiceError(code, retryable, response.status, details);
  }
}

/** Joins a route such as `/v1/operations` onto the base URL, keeping the base's path (D-41). */
function serviceUrl(base: string, route: string): URL {
  const url = new URL(base);
  url.pathname = `${url.pathname.replace(/\/+$/, '')}${route}`;
  return url;
}
