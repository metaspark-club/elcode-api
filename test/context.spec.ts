import { randomUUID } from 'node:crypto';
import { validate } from '@elcode-org/contracts';
import { buildContext, NO_TEMPLATES } from '../src/context/context-snapshot.rules.js';
import type {
  ContextInput,
  SnapshotFact,
  SnapshotFile,
} from '../src/context/context-snapshot.rules.js';
import { strategySections } from '../src/strategy/question-catalog.js';
import type { AnswerState, AnswerValue } from '../src/strategy/question-fields.js';
import type { VersionContent } from '../src/strategy/strategy-package.rules.js';
import { rowId, sampleAnswer } from './strategy-samples.js';

const BRAND = '019a8f00-0000-7000-8000-0000000000b1';
const POST = '019a8f00-0000-7000-8000-0000000000c1';
const VERSION = '019a8f00-0000-7000-8000-0000000000d1';
const FACT = '019a8f00-0000-7000-8000-000000000010';
const OTHER_FACT = '019a8f00-0000-7000-8000-000000000011';
const LOGO_FILE = '019a8f00-0000-7000-8000-0000000000e1';
const FONT_FILE = '019a8f00-0000-7000-8000-0000000000e2';

type Overrides = Partial<Record<string, { state?: AnswerState; value?: AnswerValue }>>;

/** A published version with every catalog question answered from the shared samples. */
function versionContent(overrides: Overrides = {}): VersionContent {
  return {
    gaps: [],
    facts: [],
    assets: [
      {
        file_id: LOGO_FILE,
        revision: 2,
        kind: 'photo',
        name: 'logo.png',
        mime_type: 'image/png',
        sha256: 'a'.repeat(64),
      },
      {
        file_id: FONT_FILE,
        revision: 1,
        kind: 'font',
        name: 'brand.woff2',
        mime_type: 'font/woff2',
        sha256: 'b'.repeat(64),
      },
    ],
    sections: strategySections.map((section) => ({
      section_id: section.id,
      review: null,
      questions: section.questions.map((question) => {
        const override = overrides[question.id];
        const value = override?.value ?? sampleAnswer(question, 'initial', FACT, LOGO_FILE);
        if (question.id === '6.4') {
          const fonts = value['s6.fonts'];
          if (Array.isArray(fonts))
            for (const row of fonts) Object.assign(row as object, { asset_id: FONT_FILE });
        }
        return {
          question_id: question.id,
          revision: 1,
          state: override?.state ?? 'answered',
          value,
        };
      }),
    })),
  };
}

function fact(id: string, change: Partial<SnapshotFact> = {}): SnapshotFact {
  return {
    factId: id,
    revision: 3,
    statement: 'Open every day from 6am',
    type: 'policy',
    publicUse: 'yes',
    condition: null,
    validFrom: null,
    validTo: null,
    supportLevel: 'documented',
    linkedFields: [],
    source: 'user_statement',
    updatedAt: new Date('2026-12-01T10:00:00Z'),
    ...change,
  };
}

function file(fileId: string, change: Partial<SnapshotFile> = {}): SnapshotFile {
  return {
    fileId,
    revisionId: fileId.replace(/^.{8}/, 'aaaaaaaa'),
    revision: 1,
    description: 'Members training at sunrise',
    mood: ['energetic'],
    tags: ['gym'],
    flags: [],
    peopleConsent: 'yes',
    createdAt: new Date('2026-12-01T10:00:00Z'),
    ...change,
  };
}

function input(change: Partial<ContextInput> = {}): ContextInput {
  return {
    brandId: BRAND,
    post: { id: POST, briefRevision: 4 },
    version: { id: VERSION, number: 2, content: versionContent() },
    facts: [fact(FACT)],
    photos: [],
    assets: new Map([
      [
        LOGO_FILE,
        file(LOGO_FILE, { revision: 2, description: null, peopleConsent: 'not_applicable' }),
      ],
      [FONT_FILE, file(FONT_FILE)],
    ]),
    ranked: { facts: [], photos: [], passages: [] },
    ...change,
  };
}

const withId = (snapshot: object) => ({ ...snapshot, snapshot_id: randomUUID() });

describe('context snapshot', () => {
  it('validates against the contract for a fully answered version', () => {
    const { snapshot } = buildContext(input());
    expect(validate('context-snapshot', withId(snapshot))).toEqual({ valid: true });
    expect(snapshot).toMatchObject({
      schema_version: 1,
      brand_id: BRAND,
      language: 'en',
      package_version: 2,
      exemplars: [],
      recent_posts: [],
      learned_rules: [],
      template_catalogue_version: NO_TEMPLATES,
      missing_context: [],
    });
  });

  it('carries every mappable field of the package', () => {
    const { fields } = buildContext(input()).snapshot;
    expect(Object.keys(fields).sort()).toEqual(
      [
        'p.channels',
        'p.constraints.competitor_policy',
        'p.constraints.legal',
        'p.geo',
        'p.name.display',
        'p.name.glossary',
        'p.name.variants',
        'p.offer.items',
        'p.offer.oneliner',
        's3.segments',
        's4.ctas',
        's4.differentiators',
        's4.goals.business',
        's4.key_messages',
        's4.objectives',
        's4.positioning.category',
        's4.positioning.statement',
        's4.rtb',
        's4.value_prop',
        's5.claims.forbidden',
        's5.hashtags',
        's5.language.variety',
        's5.length.per_channel',
        's5.pov',
        's5.samples.golden',
        's5.samples.offbrand',
        's5.style.emoji',
        's5.tone.dials',
        's5.topics.avoid',
        's5.vocab.banned',
        's5.vocab.signature',
        's5.voice.summary',
        's5.voice.traits',
        's6.ai.allowed_subjects',
        's6.ai.forbidden_motifs',
        's6.ai.people_generation',
        's6.colours',
        's6.fonts',
        's6.imagery.details',
        's6.imagery.people',
        's6.imagery.style',
        's6.logos',
        's6.mood.anti',
        's6.mood.words',
        's7.cadence',
        's7.campaigns',
        's7.pillars',
      ].sort(),
    );
  });

  it('merges 3.1 to 3.3 into one list of audience groups', () => {
    const segments = buildContext(input()).snapshot.fields['s3.segments'];
    expect(segments).toHaveLength(1);
    expect(segments?.[0]).toMatchObject({
      id: rowId('s3.segments', 1),
      name: expect.any(String) as string,
      jobs: { functional: expect.any(String) as string },
      pains: [expect.any(String)],
      objections: [expect.any(String)],
      proof_needed: [expect.any(String)],
    });
  });

  it('leaves out rows without the values the contract requires, and references to them', () => {
    const content = versionContent({
      '4.1': { value: { 's4.objectives': [{ id: 'o1', metric: 'Bookings' }] } },
    });
    const { fields } = buildContext(
      input({ version: { id: VERSION, number: 2, content } }),
    ).snapshot;
    expect(fields['s4.objectives']).toBeUndefined();
    // Every sample campaign points at objective 1, which is gone, so no campaign is complete.
    expect(fields['s7.campaigns']).toBeUndefined();
  });

  it('lists Decide later and unanswered questions as known gaps, without their values', () => {
    const content = versionContent({
      '4.5': { state: 'decide_later' },
      '3.2': { state: 'empty' },
    });
    const { snapshot } = buildContext(input({ version: { id: VERSION, number: 2, content } }));
    expect(snapshot.fields['s4.ctas']).toBeUndefined();
    expect(snapshot.fields['s3.segments']?.[0]?.jobs).toBeUndefined();
    expect(snapshot.missing_context).toEqual([
      's3.segments[].jobs.functional',
      's3.segments[].pains',
      's3.segments[].voc.phrases',
      's4.ctas',
    ]);
    expect(snapshot.proposed_keys).toBeUndefined();
  });

  it('keeps a reason to believe only when its fact is in the ledger, and links the fact to it', () => {
    const linked = buildContext(input()).snapshot;
    expect(linked.fields['s4.rtb']).toEqual([
      { statement: expect.any(String) as string, fact_id: FACT },
    ]);
    expect(linked.fact_ledger[0]?.linked_fields).toEqual(['s4.rtb']);

    const unlinked = buildContext(input({ facts: [fact(OTHER_FACT)] })).snapshot;
    expect(unlinked.fields['s4.rtb']).toBeUndefined();
    expect(JSON.stringify(unlinked)).not.toContain(FACT);
  });

  it('sends public facts without a condition and conditional facts with theirs', () => {
    const { snapshot } = buildContext(
      input({
        facts: [
          fact(FACT, { linkedFields: ['p.offer.items'] }),
          fact(OTHER_FACT, {
            publicUse: 'conditional',
            condition: 'Until 31 December',
            validTo: '2026-12-31',
            source: { fileId: LOGO_FILE, sourceRevisionId: VERSION, locator: 'P2 · page 1' },
          }),
        ],
      }),
    );
    expect(snapshot.fact_ledger).toEqual([
      {
        fact_id: FACT,
        brand_id: BRAND,
        statement: 'Open every day from 6am',
        type: 'policy',
        source: 'user_statement',
        status: 'confirmed',
        public_use: 'yes',
        support_level: 'documented',
        linked_fields: ['p.offer.items', 's4.rtb'],
      },
      {
        fact_id: OTHER_FACT,
        brand_id: BRAND,
        statement: 'Open every day from 6am',
        type: 'policy',
        source: { source_id: LOGO_FILE, source_revision_id: VERSION, locator: 'P2 · page 1' },
        status: 'confirmed',
        public_use: 'conditional',
        condition: 'Until 31 December',
        valid_to: '2026-12-31',
        support_level: 'documented',
      },
    ]);
  });

  it('puts only eligible frozen files into fields and the logo candidates', () => {
    const eligible = buildContext(input()).snapshot;
    expect(eligible.fields['s6.logos']?.[0]?.asset_id).toBe(`asset_${LOGO_FILE}`);
    expect(eligible.fields['s6.fonts']?.[0]?.asset_id).toBe(`asset_${FONT_FILE}`);
    expect(eligible.retrieval_candidates.logos).toEqual([
      expect.objectContaining({
        asset_id: `asset_${LOGO_FILE}`,
        kind: 'logo',
        description: 'Primary logo',
        people_consent: 'not_applicable',
      }),
    ]);

    const none = buildContext(input({ assets: new Map() })).snapshot;
    expect(none.fields['s6.logos']).toBeUndefined();
    expect(none.fields['s6.fonts']?.[0]).not.toHaveProperty('asset_id');
    expect(none.retrieval_candidates.logos).toEqual([]);
    expect(JSON.stringify(none)).not.toContain(LOGO_FILE);
    expect(JSON.stringify(none)).not.toContain(FONT_FILE);
  });

  it('offers a linked logo as a logo only, never also as a photo', () => {
    const logoAsPhoto = file(LOGO_FILE, { revision: 2 });
    const { snapshot } = buildContext(input({ photos: [logoAsPhoto, file(randomUUID())] }));
    expect(snapshot.retrieval_candidates.photos.map((photo) => photo.asset_id)).not.toContain(
      `asset_${LOGO_FILE}`,
    );
    expect(snapshot.retrieval_candidates.photos).toHaveLength(1);
    expect(snapshot.retrieval_candidates.logos).toHaveLength(1);
  });

  it('ignores an eligible file whose revision is not the frozen one', () => {
    const assets = new Map([[LOGO_FILE, file(LOGO_FILE, { revision: 3 })]]);
    const { snapshot } = buildContext(input({ assets }));
    expect(snapshot.retrieval_candidates.logos).toEqual([]);
    expect(snapshot.fields['s6.logos']).toBeUndefined();
  });

  it('offers at most 20 photos and 20 candidate facts, newest first', () => {
    const photos = Array.from({ length: 22 }, (_, i) =>
      file(randomUUID(), { createdAt: new Date(Date.UTC(2026, 10, i + 1)) }),
    );
    const facts = Array.from({ length: 22 }, (_, i) =>
      fact(randomUUID(), { updatedAt: new Date(Date.UTC(2026, 10, i + 1)) }),
    );
    const { snapshot } = buildContext(input({ photos, facts }));
    expect(snapshot.retrieval_candidates.photos).toHaveLength(20);
    expect(snapshot.retrieval_candidates.photos[0]?.asset_id).toBe(
      `asset_${photos[21]?.fileId ?? ''}`,
    );
    expect(snapshot.retrieval_candidates.facts).toHaveLength(20);
    expect(snapshot.retrieval_candidates.facts[0]?.fact_id).toBe(facts[21]?.factId);
    expect(snapshot.fact_ledger).toHaveLength(22);
    expect(snapshot.retrieval_candidates.passages).toEqual([]);
  });

  it('takes at most two golden and one off-brand voice anchor from 5.3', () => {
    const sample = (id: string) => ({
      id,
      platform: 'instagram',
      text: `Sample ${id}`,
      reason: 'Sounds like us',
    });
    const content = versionContent({
      '5.3': {
        value: {
          's5.samples.golden': [sample('g1'), sample('g2'), sample('g3')],
          's5.samples.offbrand': [sample('x1'), sample('x2')],
        },
      },
    });
    const { voice_anchors } = buildContext(
      input({ version: { id: VERSION, number: 2, content } }),
    ).snapshot;
    expect(voice_anchors.golden.map((item) => item.sample_id)).toEqual(['g1', 'g2']);
    expect(voice_anchors.off_brand.map((item) => item.sample_id)).toEqual(['x1']);
    expect(voice_anchors.golden[0]?.language).toBe('en');
  });

  it('depends on the version, the brief revision, every fact and every file revision it sends', () => {
    const photo = file(randomUUID(), { revision: 5 });
    const logo = input().assets.get(LOGO_FILE);
    const font = input().assets.get(FONT_FILE);
    const { dependsOn } = buildContext(input({ photos: [photo] }));
    expect(dependsOn).toEqual(
      [
        { record_type: 'brief_revision', record_id: POST, revision: 4 },
        { record_type: 'fact', record_id: FACT, revision: 3 },
        { record_type: 'package_version', record_id: VERSION, revision: 2 },
        { record_type: 'source_revision', record_id: photo.revisionId, revision: 5 },
        { record_type: 'source_revision', record_id: logo?.revisionId, revision: 2 },
        { record_type: 'source_revision', record_id: font?.revisionId, revision: 1 },
      ].sort((a, b) =>
        `${a.record_type}:${a.record_id ?? ''}` < `${b.record_type}:${b.record_id ?? ''}` ? -1 : 1,
      ),
    );
  });

  it('has a content hash that is stable for the same data and changes with a fact', () => {
    const first = buildContext(input()).snapshot.content_hash;
    expect(first).toMatch(/^[a-f0-9]{64}$/);
    expect(buildContext(input()).snapshot.content_hash).toBe(first);
    const edited = buildContext(input({ facts: [fact(FACT, { statement: 'Open daily' })] }));
    expect(edited.snapshot.content_hash).not.toBe(first);
  });
});
