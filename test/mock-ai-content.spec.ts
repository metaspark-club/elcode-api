import { fixtures, operationSchemas, validateOperationOutput } from '@elcode-org/contracts';
import type {
  ContentClarifyInput,
  ContentClarifyOutput,
  ContentGenerateCaptionsInput,
  ContentGenerateCaptionsInputOpen,
  ContentGenerateCaptionsInputStructured,
  ContentGenerateCaptionsOutput,
  ContentGenerateCaptionsOutputProposals,
  ContentRewriteCaptionFieldInputCaption,
  ContentRewriteCaptionFieldOutput,
} from '@elcode-org/contracts';
import { checkCaptionOutput } from '../src/content/caption.rules.js';
import { buildContentOutput, isContentOperation } from '../src/mock-ai/content.js';
import type { ContentOperationType } from '../src/mock-ai/content.js';

const contentTypes = [
  'content.generate_captions',
  'content.rewrite_caption_field',
  'content.clarify',
  'content.interpret_feedback',
] as const;

function inputFixture(type: ContentOperationType, name: string): object {
  const input = fixtures[operationSchemas[type].input]?.valid[name];
  if (typeof input !== 'object' || input === null) throw new Error(`Missing ${type} ${name}`);
  return structuredClone(input);
}

function build(type: (typeof contentTypes)[number], input: object): unknown {
  const output = buildContentOutput(type, input);
  expect(validateOperationOutput(type, output)).toEqual({ valid: true });
  return output;
}

const structured = () =>
  inputFixture(
    'content.generate_captions',
    'happy-path',
  ) as unknown as ContentGenerateCaptionsInputStructured;

function captions(input: object): ContentGenerateCaptionsOutput {
  const output = build('content.generate_captions', input) as ContentGenerateCaptionsOutput;
  // The API's own check of a caption result accepts every mock result.
  expect(checkCaptionOutput(input as ContentGenerateCaptionsInput, output)).toBeUndefined();
  return output;
}

function proposals(input: object): ContentGenerateCaptionsOutputProposals {
  const output = captions(input);
  if (!('candidates' in output)) throw new Error('Expected caption proposals');
  return output;
}

/** Every fact ID a proposal names, wherever it names one. */
function citedFacts(output: ContentGenerateCaptionsOutputProposals) {
  return [
    ...output.brief.angles.flatMap((angle) => angle.allowed_fact_ids),
    ...output.evidence_selection.selected.map((item) => item.id),
    ...output.candidates.flatMap((c) => c.claims_used.map((claim) => claim.fact_id)),
    ...[...output.audits, ...(output.prior_audits ?? [])].flatMap((audit) =>
      audit.claims.flatMap((claim) =>
        'fact_id' in claim && claim.fact_id !== null ? [claim.fact_id] : [],
      ),
    ),
  ];
}

describe('mock content builders', () => {
  it('recognizes the supported text and visual content operations', () => {
    expect(contentTypes.every(isContentOperation)).toBe(true);
    expect(isContentOperation('content.generate_visual_draft')).toBe(true);
    expect(isContentOperation('content.regenerate_background')).toBe(true);
    for (const type of ['system.echo', 'ingestion.parse_document'] as const)
      expect(isContentOperation(type)).toBe(false);
  });

  it.each(
    contentTypes.flatMap((type) =>
      Object.keys(fixtures[operationSchemas[type].input]?.valid ?? {}).map(
        (name) => [type, name] as const,
      ),
    ),
  )('%s builds a schema-valid output for the %s input fixture', (type, name) => {
    build(type, inputFixture(type, name));
  });

  it('captions take the brief, platform, format and language from the input', () => {
    const input = structured();
    input.brief = {
      platform: 'linkedin',
      format: 'linkedin_single_image',
      segment_id: 'seg_9',
      pillar_id: 'pil_2',
      campaign_id: 'camp_1',
      objective_id: 'obj_4',
      cta_id: 'cta_7',
    };
    const output = proposals(input);
    expect(output.intent).toMatchObject({
      platform: 'linkedin',
      format: 'linkedin_single_image',
      language: 'en',
      segment_id: 'seg_9',
      pillar_id: 'pil_2',
      campaign_id: 'camp_1',
      objective_id: 'obj_4',
      cta_id: 'cta_7',
    });
    expect(output.brief).toMatchObject({
      segment_id: 'seg_9',
      pillar_id: 'pil_2',
      objective_id: 'obj_4',
      cta_id: 'cta_7',
    });
    expect(output.candidates.map((c) => c.cta_id)).toEqual(['cta_7', 'cta_7', 'cta_7']);
  });

  it('captions fill a missing brief ID from the snapshot rows, and the message from 4.2', () => {
    const input = structured();
    input.brief = { ...input.brief, pillar_id: null };
    const output = proposals(input);
    expect(output.brief.pillar_id).toBe('p1');
    expect(output.brief.message_id).toBe('M1');
    expect(output.intent.pillar_id).toBeNull();
  });

  it('captions keep a brief without a CTA without one (D-33)', () => {
    const input = structured();
    input.brief = { ...input.brief, cta_id: null };
    const output = proposals(input);
    expect(output.brief.cta_id).toBeNull();
    for (const candidate of output.candidates)
      expect(candidate).toMatchObject({ cta_id: null, cta: null });
  });

  it('captions use the wording of the chosen CTA row', () => {
    const input = structured();
    input.snapshot.fields['s4.ctas'] = [
      { id: 'cta_7', wording: 'Book a free trial.', priority: 'primary', audience: ['A'] },
    ];
    input.brief = { ...input.brief, cta_id: 'cta_7' };
    const output = proposals(input);
    for (const candidate of output.candidates)
      expect(candidate).toMatchObject({ cta_id: 'cta_7', cta: 'Book a free trial.' });
  });

  it('captions cite only facts from the input ledger, stating them as the ledger does', () => {
    const input = structured();
    input.snapshot.fact_ledger = [
      {
        fact_id: 'fact_own_1',
        brand_id: input.snapshot.brand_id,
        statement: 'Our coaches hold national certificates.',
        type: 'credential',
        source: 'user_statement',
        status: 'confirmed',
        public_use: 'yes',
        support_level: 'stated',
      },
    ];
    const output = proposals(input);
    const cited = citedFacts(output);
    expect(cited.length).toBeGreaterThan(0);
    expect(new Set(cited)).toEqual(new Set(['fact_own_1']));
    for (const candidate of output.candidates) {
      for (const claim of candidate.claims_used) {
        expect(claim.text_span).toBe('Our coaches hold national certificates.');
        expect(candidate.caption).toContain(claim.text_span);
      }
      expect(candidate.char_count).toBe(candidate.caption.length);
    }
    for (const audit of output.audits)
      for (const claim of audit.claims)
        expect(output.candidates.map((c) => c.caption).join()).toContain(claim.span);
  });

  it('captions make no fact claims when the ledger is empty', () => {
    const input = structured();
    input.snapshot.fact_ledger = [];
    const output = proposals(input);
    expect(citedFacts(output)).toEqual([]);
    expect(output.candidates[0].caption).not.toContain('multidisciplinary team');
    for (const candidate of output.candidates)
      expect(candidate.char_count).toBe(candidate.caption.length);
  });

  it('captions for an open request leave the brief IDs the request did not give unset', () => {
    const input = inputFixture(
      'content.generate_captions',
      'open-request',
    ) as unknown as ContentGenerateCaptionsInputOpen;
    const output = proposals(input);
    expect(output.intent).toMatchObject({
      platform: null,
      format: null,
      segment_id: null,
      pillar_id: null,
      objective_id: null,
      cta_id: null,
    });
    expect(output.brief).toMatchObject({ segment_id: 'A', cta_id: 'CTA4' });
  });

  it.each([
    ['revision_instructions', 'Shorter, please. mock:two_candidates'],
    ['user_request', 'mock:two_candidates'],
  ] as const)('the marker in %s picks the two-candidate variant', (field, text) => {
    const input =
      field === 'user_request'
        ? inputFixture('content.generate_captions', 'open-request')
        : { ...structured(), revision_instructions: text };
    const output = proposals({
      ...input,
      ...(field === 'user_request' ? { user_request: text } : {}),
    });
    expect(output.candidates).toHaveLength(2);
    expect(output.warnings.length).toBeGreaterThan(0);
  });

  it('the unsupported_claim_removed marker keeps the prior audit and its warning', () => {
    const output = proposals({
      ...structured(),
      revision_instructions: 'mock:unsupported_claim_removed',
    });
    expect(output.prior_audits?.length).toBeGreaterThan(0);
    expect(output.warnings).toEqual(['Removed an unsupported delivery guarantee.']);
  });

  it('the clarifying_question marker asks a question with the input IDs', () => {
    const output = captions({ ...structured(), revision_instructions: 'mock:clarifying_question' });
    if (!('intent' in output) || 'candidates' in output) throw new Error('Expected a question');
    expect(output.intent.clarifying_question).toEqual(expect.any(String));
    expect(output.intent).toMatchObject({ segment_id: 'A', objective_id: 'O1', cta_id: 'CTA4' });
    // The fixture asks which platform, so the platform stays unresolved.
    expect(output.intent.platform).toBeNull();
  });

  it('the needs_input marker lists the snapshot gaps, or the fixture gaps when there are none', () => {
    const input = { ...structured(), revision_instructions: 'mock:needs_input' };
    expect(captions(input)).toEqual({
      warnings: [],
      needs_input: ['s5.vocab.banned', 's4.offers'],
      injection_suspected: false,
    });
    input.snapshot.missing_context = [];
    expect(captions(input)).toMatchObject({ needs_input: ['s3.segments', 'p.facts'] });
  });

  it.each(['mock:nothing_like_it', 'mock:constructor', 'mock:__proto__'])(
    'an unknown marker (%s) gives the normal result',
    (marker) => {
      const output = proposals({ ...structured(), revision_instructions: marker });
      expect(output.candidates).toHaveLength(3);
    },
  );

  it('rewrite options fit max_chars and make no fact claims', () => {
    const input = inputFixture(
      'content.rewrite_caption_field',
      'happy-path',
    ) as ContentRewriteCaptionFieldInputCaption;
    const output = build('content.rewrite_caption_field', {
      ...input,
      max_chars: 12,
    }) as ContentRewriteCaptionFieldOutput;
    expect(output.options).toHaveLength(3);
    for (const option of output.options) {
      expect(option.text.length).toBeGreaterThan(0);
      expect(option.text.length).toBeLessThanOrEqual(12);
      expect(option.claims_used).toEqual([]);
    }
    const tiny = build('content.rewrite_caption_field', {
      ...input,
      max_chars: 1,
    }) as ContentRewriteCaptionFieldOutput;
    for (const option of tiny.options) expect(option.text).toHaveLength(1);
  });

  it('clarify returns a default that is one of its options', () => {
    const input = inputFixture('content.clarify', 'happy-path') as ContentClarifyInput;
    const output = build('content.clarify', input) as ContentClarifyOutput;
    expect(output.options).toContain(output.default);
  });
});
