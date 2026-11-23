export class InvalidStateTransitionError extends Error {
  constructor() {
    super('State transition is not allowed or the record is unavailable');
    this.name = 'InvalidStateTransitionError';
  }
}
export class IdempotencyConflictError extends Error {
  constructor() {
    super('Request ID conflicts with an existing request');
    this.name = 'IdempotencyConflictError';
  }
}
export class PersistenceNotFoundError extends Error {
  constructor() {
    super('Record is unavailable');
    this.name = 'PersistenceNotFoundError';
  }
}
export class DuplicateRecordError extends Error {
  constructor() {
    super('Record already exists');
    this.name = 'DuplicateRecordError';
  }
}
export class RevisionConflictError extends Error {
  constructor() {
    super('Revision has changed');
    this.name = 'RevisionConflictError';
  }
}
