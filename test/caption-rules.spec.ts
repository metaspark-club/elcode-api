import {
  audienceOutsidePillar,
  candidateFacts,
  checkCaptionOutput,
  checkRewriteOutput,
  optionFacts,
  replaceTarget,
  rewriteTarget,
} from '../src/content/caption.rules.js';
import type {
  ContentGenerateCaptionsInput,
  ContentGenerateCaptionsOutput,
  ContentRewriteCaptionFieldInput,
  ContentRewriteCaptionFieldOutput,
} from '@elcode-org/contracts';

// Partial fixtures: the rules read only the fields given here.
const rewriteInput = (value: object) => value as ContentRewriteCaptionFieldInput;
const rewriteOutput = (value: object) => value as ContentRewriteCaptionFieldOutput;
const captionsInput = (value: object) => value as ContentGenerateCaptionsInput;
const captionsOutput = (value: object) => value as ContentGenerateCaptionsOutput;

const fact = '019a8f00-0000-7000-8000-0000000000f1';
const other = '019a8f00-0000-7000-8000-0000000000f2';

describe('caption rules', () => {
  describe('rewriteTarget', () => {
    it('gives the room left under 2,200 characters', () => {
      expect(rewriteTarget('Hook. Body text.', 'Hook.')).toEqual({ maxChars: 2200 - 11 });
    });

    it('refuses text that is missing or appears more than once', () => {
      expect(rewriteTarget('Hook. Body.', 'Nope')).toEqual({ error: 'missing' });
      expect(rewriteTarget('Go. Go.', 'Go.')).toEqual({ error: 'repeated' });
    });
  });

  it('replaces the exact text once, without replacement patterns', () => {
    expect(replaceTarget('Hook. Body.', 'Hook.', 'New $& hook.')).toBe('New $& hook. Body.');
  });

  describe('checkRewriteOutput', () => {
    const input = rewriteInput({
      max_chars: 20,
      snapshot: { fact_ledger: [{ fact_id: fact }] },
    });
    const output = (texts: string[], cited?: string) => ({
      options: texts.map((text) => ({
        text,
        why: 'Short.',
        claims_used: cited ? [{ fact_id: cited, text_span: text }] : [],
      })),
      audits: texts.map((_, i) => ({ candidate: String(i + 1), claims: [], pass: true })),
    });
    const check = (value: object) => checkRewriteOutput(input, rewriteOutput(value));

    it('accepts options within max_chars citing sent facts', () => {
      expect(check(output(['One', 'Two', 'Three'], fact))).toBeUndefined();
    });

    it('refuses an over-long option', () => {
      expect(check(output(['One', 'x'.repeat(21), 'Three']))?.path).toBe('/options/1/text');
    });

    it('refuses a fact that was not sent, in an option or an audit', () => {
      expect(check(output(['One', 'Two', 'Three'], other))?.path).toBe('/options');
      const audited = output(['One', 'Two', 'Three']);
      audited.audits[0] = {
        candidate: '1',
        claims: [{ fact_id: other }] as never[],
        pass: true,
      };
      expect(check(audited)?.path).toBe('/audits');
    });
  });

  describe('checkCaptionOutput', () => {
    const input = captionsInput({ snapshot: { fact_ledger: [{ fact_id: fact }] } });
    const output = (used: string[], audited: string[] = []) =>
      captionsOutput({
        candidates: [
          {
            angle_id: 'a',
            caption: 'Hook. Body.',
            claims_used: used.map((fact_id) => ({ fact_id, text_span: 'Hook.' })),
          },
        ],
        audits: [{ candidate: 'a', claims: audited.map((fact_id) => ({ fact_id })), pass: true }],
        scores: [{ candidate: 'a', overall: 0.9 }],
        recommended: 'a',
      });

    it('accepts candidates and audits citing only sent facts', () => {
      expect(checkCaptionOutput(input, output([fact], [fact]))).toBeUndefined();
    });

    it("refuses a candidate's claims_used citing a fact that was not sent", () => {
      expect(checkCaptionOutput(input, output([other]))?.path).toBe('/candidates');
      expect(checkCaptionOutput(input, output(['not-sent']))?.path).toBe('/candidates');
    });

    it('refuses an audit citing a fact that was not sent', () => {
      expect(checkCaptionOutput(input, output([fact], [other]))?.path).toBe('/audits');
    });
  });

  it('collects the facts a candidate or an option states', () => {
    const captions = captionsOutput({
      candidates: [
        { angle_id: 'a', claims_used: [{ fact_id: fact, text_span: 'x' }] },
        { angle_id: 'b', claims_used: [] },
      ],
      audits: [
        { candidate: 'a', claims: [{ fact_id: fact }, { fact_id: other }, { verdict: 'price' }] },
        { candidate: 'b', claims: [] },
      ],
    });
    expect(candidateFacts(captions, 'a')).toEqual([fact, other]);
    expect(candidateFacts(captions, 'b')).toEqual([]);
    expect(candidateFacts(captions, 'c')).toBeUndefined();

    const rewrite = rewriteOutput({
      options: [{ claims_used: [] }, { claims_used: [{ fact_id: fact }] }, { claims_used: [] }],
      audits: [
        { candidate: '1', claims: [] },
        { candidate: '2', claims: [{ fact_id: other }] },
      ],
    });
    expect(optionFacts(rewrite, 1)).toEqual([fact, other]);
    expect(optionFacts(rewrite, 0)).toEqual([]);
  });

  describe('audienceOutsidePillar', () => {
    const fields = (audiences?: string[]) => ({
      's7.pillars': [{ id: 'p1', name: 'Tips', ...(audiences ? { audiences } : {}) }],
    });

    it('allows any audience when the pillar lists none', () => {
      expect(audienceOutsidePillar(fields(), 'p1', 'a1')).toBe(false);
      expect(audienceOutsidePillar(fields([]), 'p1', 'a1')).toBe(false);
    });

    it('refuses an audience the pillar does not list', () => {
      expect(audienceOutsidePillar(fields(['a1']), 'p1', 'a1')).toBe(false);
      expect(audienceOutsidePillar(fields(['a1']), 'p1', 'a2')).toBe(true);
    });
  });
});
