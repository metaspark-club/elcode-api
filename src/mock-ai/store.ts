import { Injectable } from '@nestjs/common';
import type { MockRequest } from './validation.js';

export interface StoredOperation {
  readonly id: string;
  readonly request: MockRequest;
  readonly createdAt: number;
  cancelled: boolean;
}

@Injectable()
export class MockAiStore {
  private readonly operations = new Map<string, StoredOperation>();
  private readonly requestIds = new Map<string, StoredOperation>();
  private readonly transientAttempts = new Set<string>();

  findById(id: string): StoredOperation | undefined {
    return this.operations.get(id);
  }

  findByRequestId(id: string): StoredOperation | undefined {
    return this.requestIds.get(id);
  }

  add(operation: StoredOperation): void {
    this.operations.set(operation.id, operation);
    this.requestIds.set(operation.request.request_id, operation);
  }

  firstTransientAttempt(requestId: string): boolean {
    if (this.transientAttempts.has(requestId)) return false;
    this.transientAttempts.add(requestId);
    return true;
  }
}
