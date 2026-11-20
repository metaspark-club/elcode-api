import { Job } from 'bullmq';
import {
  MAX_OPERATION_ATTEMPTS,
  nextTransportBackoff,
  operationJobId,
  transientBackoff,
} from '../src/ai-integration/worker/recovery-policy.js';

it('caps operation runs at five and doubles requeue delay up to sixty seconds', () => {
  expect(MAX_OPERATION_ATTEMPTS).toBe(5);
  expect(Array.from({ length: 8 }, (_, index) => transientBackoff(index + 1))).toEqual([
    2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000,
  ]);
});

it('doubles the transport retry delay from one second up to thirty seconds', () => {
  let delay = 1000;
  const observed = [];
  for (let retry = 0; retry < 8; retry++) {
    observed.push(delay);
    delay = nextTransportBackoff(delay);
  }
  expect(observed).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
});

it('uses a stable attempt job ID accepted by the pinned BullMQ validation without Redis', () => {
  const id = '019a8f00-0000-7000-8000-000000000002';
  expect(operationJobId(id, 0)).toBe(`${id}-1`);
  expect(operationJobId(id, 1)).toBe(`${id}-2`);
  // Exercise BullMQ's runtime validator without constructing a Redis connection.
  const validate: unknown = Reflect.get(Job.prototype, 'validateOptions');
  if (typeof validate !== 'function') throw new Error('BullMQ validator unavailable');
  expect(() => {
    Reflect.apply(validate, { opts: { jobId: operationJobId(id, 0) } }, [{ data: '{}' }]);
  }).not.toThrow();
  expect(() => {
    Reflect.apply(validate, { opts: { jobId: `${id}:1` } }, [{ data: '{}' }]);
  }).toThrow('Custom Id cannot contain :');
});
