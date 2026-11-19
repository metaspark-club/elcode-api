import {
  assertOperationTransition,
  assertOutboxTransition,
  assertProposalTransition,
} from '../src/ai-integration/state-machines.js';
import { InvalidStateTransitionError } from '../src/common/errors/persistence.errors.js';
import { canonicalJson, hashInput } from '../src/ai-integration/input-hash.js';

const operationEdges = [
  ['queued', 'running'],
  ['queued', 'cancelled'],
  ['queued', 'failed'],
  ['running', 'succeeded'],
  ['running', 'failed'],
  ['running', 'cancelled'],
  ['running', 'queued'],
] as const;
const operationStates = ['queued', 'running', 'succeeded', 'failed', 'cancelled'] as const;
for (const from of operationStates)
  for (const to of operationStates) {
    it(`operation ${from} -> ${to}`, () => {
      const allowed = operationEdges.some(([a, b]) => a === from && b === to);
      if (allowed)
        expect(() => {
          assertOperationTransition(from, to);
        }).not.toThrow();
      else
        expect(() => {
          assertOperationTransition(from, to);
        }).toThrow(InvalidStateTransitionError);
    });
  }
for (const from of ['pending', 'dispatched'] as const)
  for (const to of ['pending', 'dispatched'] as const) {
    it(`outbox ${from} -> ${to}`, () => {
      if (from === 'pending' && to === 'dispatched')
        expect(() => {
          assertOutboxTransition(from, to);
        }).not.toThrow();
      else
        expect(() => {
          assertOutboxTransition(from, to);
        }).toThrow(InvalidStateTransitionError);
    });
  }
for (const from of ['available', 'applied', 'rejected', 'stale'] as const)
  for (const to of ['available', 'applied', 'rejected', 'stale'] as const) {
    it(`proposal ${from} -> ${to}`, () => {
      if (from === 'available' && to !== 'available')
        expect(() => {
          assertProposalTransition(from, to);
        }).not.toThrow();
      else
        expect(() => {
          assertProposalTransition(from, to);
        }).toThrow(InvalidStateTransitionError);
    });
  }
it('canonicalizes nested objects without changing array order', () => {
  expect(canonicalJson({ z: [{ b: 2, a: 1 }], a: null })).toBe('{"a":null,"z":[{"a":1,"b":2}]}');
  expect(hashInput({ b: { y: 2, x: 1 }, a: true }, [])).toBe(
    hashInput({ a: true, b: { x: 1, y: 2 } }, []),
  );
  expect(hashInput([1, 2], [])).not.toBe(hashInput([2, 1], []));
  expect(hashInput({}, [{ kind: 'file', id: 'one', revisionId: 'revision-one' }])).not.toBe(
    hashInput({}, []),
  );
  expect(hashInput({}, [])).toMatch(/^[a-f0-9]{64}$/);
});

it('omits undefined object properties recursively so hashing matches JSON storage', () => {
  expect(canonicalJson({ b: undefined, a: { missing: undefined, value: 1 } })).toBe(
    '{"a":{"value":1}}',
  );
  expect(hashInput({ a: 1, b: undefined }, [])).toBe(hashInput({ a: 1 }, []));
});
it.each([
  { value: undefined },
  { value: [undefined] },
  { value: { nested: [undefined] } },
  { value: Array(1) },
])('rejects undefined at the root or inside arrays: %p', ({ value }) => {
  expect(() => canonicalJson(value)).toThrow(TypeError);
});

it('hashes the exact dependency revision ID', () => {
  expect(hashInput({}, [{ kind: 'file', id: 'source-one', revisionId: 'revision-one' }])).not.toBe(
    hashInput({}, [{ kind: 'file', id: 'source-one', revisionId: 'revision-two' }]),
  );
});
