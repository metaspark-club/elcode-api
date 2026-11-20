import { HttpException } from '@nestjs/common';
import type { ErrorInfo } from '@elcode-org/contracts';

export class MockAiError extends HttpException {
  constructor(
    status: number,
    readonly body: ErrorInfo,
  ) {
    super(body, status);
  }
}
