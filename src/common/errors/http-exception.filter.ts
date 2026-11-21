import { Catch, HttpException, HttpStatus } from '@nestjs/common';
import type { ArgumentsHost, ExceptionFilter } from '@nestjs/common';
import type { Request, Response } from 'express';
import { PinoLogger } from 'nestjs-pino';
import { ReadinessUnavailableError } from '../../health/health.controller.js';
import { ApiError } from './api.error.js';

@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  constructor(private readonly logger: PinoLogger) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const context = host.switchToHttp();
    const request = context.getRequest<Request>();
    const response = context.getResponse<Response>();
    const status = exception instanceof HttpException ? exception.getStatus() : 500;
    if (status >= 500 && !(exception instanceof ReadinessUnavailableError)) {
      // Do not serialize arbitrary errors: messages/stacks may contain secrets or SQL.
      this.logger.error({ request_id: request.id }, 'Unhandled HTTP error');
    }
    response.status(status).json({
      error: {
        code:
          exception instanceof ReadinessUnavailableError
            ? 'DEPENDENCIES_UNAVAILABLE'
            : exception instanceof ApiError
              ? exception.code
              : (HttpStatus[status] ?? 'HTTP_ERROR'),
        message:
          exception instanceof ReadinessUnavailableError
            ? 'Dependencies are unavailable'
            : exception instanceof ApiError
              ? exception.message
              : status >= 500
                ? 'Internal server error'
                : 'Request could not be completed',
        request_id: request.id,
        ...(exception instanceof ReadinessUnavailableError ? { details: exception.report } : {}),
      },
    });
  }
}
