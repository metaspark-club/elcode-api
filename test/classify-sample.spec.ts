import { Buffer } from 'node:buffer';
import { classifySample } from '../src/ingestion/classify-sample.js';

it('uses a prefix of the first passage and shares the character limit with the outline', () => {
  expect(
    classifySample(
      [
        { label: 'P1', text: 'abc😀def' },
        { label: 'P2', text: 'unused' },
      ],
      ['Outline'],
      6,
    ),
  ).toEqual({ passages: [{ label: 'P1', text: 'abc' }], outline: ['Out'] });
});

it('leaves room in the wire request even when every character needs JSON escaping', () => {
  const maxCharacters = 600_000;
  const text = '\u0001'.repeat(maxCharacters);
  const sample = classifySample([{ label: 'P1', text }], [text], maxCharacters);
  expect(sample.passages[0]?.text.length).toBe(450_000);
  expect(sample.outline[0]?.length).toBe(150_000);
  expect(Buffer.byteLength(JSON.stringify(sample))).toBeLessThan(5_000_000);
});
