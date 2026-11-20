import { createHash, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { AI_SECRET_HEADER } from '../common/ai-service-auth.js';
import { MockAiError } from './errors.js';

export function serviceSecretAuth(secret: string) {
  const expected = createHash('sha256').update(secret).digest();
  return (request: Request, _response: Response, next: NextFunction): void => {
    const header = request.headers[AI_SECRET_HEADER];
    const supplied = createHash('sha256')
      .update(typeof header === 'string' ? header : '')
      .digest();
    if (!timingSafeEqual(expected, supplied)) {
      next(
        new MockAiError(401, {
          code: 'unauthorized',
          message: 'Missing or invalid service secret',
          retryable: false,
        }),
      );
      return;
    }
    next();
  };
}
