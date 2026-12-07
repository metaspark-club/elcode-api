import { Catch, HttpException, HttpStatus } from '@nestjs/common';
import type { ArgumentsHost, ExceptionFilter } from '@nestjs/common';
import type { Request, Response } from 'express';
import { PinoLogger } from 'nestjs-pino';
import { databaseErrorCode } from '../../db/database-error.js';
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
      // Never log the message: it may contain secrets, SQL or parameters (Drizzle puts them
      // there). The class, a driver code and the stack's frame lines are safe to log.
      this.logger.error(
        { request_id: request.id, ...errorFacts(exception) },
        'Unhandled HTTP error',
      );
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

function errorFacts(exception: unknown) {
  if (!(exception instanceof Error)) return { error_name: typeof exception };
  return {
    error_name: exception.name,
    error_code: databaseErrorCode(exception),
    // Keep only frame lines: the stack's first lines repeat the (possibly multi-line) message,
    // and a message line may itself start with `at `.
    error_frames: (exception.stack ?? '')
      .split('\n')
      .slice(exception.message.split('\n').length)
      .map((line) => line.trim())
      .filter((line) => line.startsWith('at ')),
  };
}
