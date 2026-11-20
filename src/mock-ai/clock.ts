export interface Clock {
  now(): number;
}

export const MOCK_CLOCK = Symbol('MOCK_CLOCK');
