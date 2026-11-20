import { Catch, HttpException } from '@nestjs/common';
import type { ArgumentsHost, ExceptionFilter } from '@nestjs/common';
import type { ErrorInfo } from '@elcode-org/contracts';
import type { Request, Response } from 'express';
import type { Logger } from 'pino';
import { MockAiError } from './errors.js';

@Catch()
export class MockAiExceptionFilter implements ExceptionFilter {
  constructor(private readonly logger: Logger) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const context = host.switchToHttp();
    const response = context.getResponse<Response>();
    const status = exception instanceof HttpException ? exception.getStatus() : 500;
    let body: ErrorInfo;
    if (exception instanceof MockAiError) body = exception.body;
    else if (status === 404)
      body = { code: 'not_found', message: 'Route not found', retryable: false };
    else if (status === 413)
      body = { code: 'invalid_request', message: 'Request body too large', retryable: false };
    else if (status >= 400 && status < 500) {
      // Parser messages may contain the submitted body; return only safe validation metadata.
      body = {
        code: 'invalid_request',
        message: 'Invalid request body',
        retryable: false,
        details: { errors: [{ path: '', message: 'Body could not be parsed', keyword: 'parse' }] },
      };
    } else {
      body = { code: 'internal', message: 'Internal mock AI error', retryable: true };
      this.logger.error(
        { request_id: context.getRequest<Request>().id },
        'Unhandled mock AI error',
      );
    }
    response.status(status).json(body);
  }
}
