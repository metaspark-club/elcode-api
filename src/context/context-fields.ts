import type {
  ContextSnapshotCampaign,
  ContextSnapshotCta,
  ContextSnapshotFields,
  ContextSnapshotMessage,
  ContextSnapshotObjective,
  ContextSnapshotPillar,
  ContextSnapshotSegment,
  ContextSnapshotVoiceAnchors,
} from '@elcode-org/contracts';
import { strategySections } from '../strategy/question-catalog.js';
import type { AnswerValue, Field } from '../strategy/question-fields.js';
import type { VersionContent } from '../strategy/strategy-package.rules.js';

/** What the frozen answers may point at: ledger facts and eligible files (by file ID). */
export interface Allowed {
  facts: ReadonlySet<string>;
  assets: ReadonlyMap<string, string>;
}

export interface ProjectedFields {
  fields: ContextSnapshotFields;
  missingContext: string[];
  /** Ledger fact ID → the field keys of the package that reference it. */
  factFields: Map<string, string[]>;
  voiceAnchors: ContextSnapshotVoiceAnchors;
  /** Logo rows whose file is eligible, in answer order. */
  logos: Array<{ fileId: string; variant: string }>;
  /** IDs of the eligible files that `fields` references. */
  files: Set<string>;
}

type Row = Record<string, unknown>;
type Mutable<T> = { -readonly [K in keyof T]: T[K] };

const isRow = (value: unknown): value is Row =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function text(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function texts(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.map(text).filter((item) => item !== undefined);
  return items.length > 0 ? items : undefined;
}

function rows(value: unknown): Row[] {
  return Array.isArray(value) ? value.filter(isRow) : [];
}

function integer(value: unknown, min: number, max = Infinity): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
    ? value
    : undefined;
}

function number(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function oneOf<T extends string>(value: unknown, options: readonly T[]): T | undefined {
  return options.find((option) => option === value);
}

function date(value: unknown): string | undefined {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : undefined;
}

/** Drops undefined members, so optional contract properties are absent rather than null. */
function compact<T extends object>(object: T): T {
  const copy = { ...object };
  for (const [key, value] of Object.entries(copy))
    if (value === undefined) Reflect.deleteProperty(copy, key);
  return copy;
}

const platforms = ['linkedin', 'instagram'] as const;

function platformList(value: unknown) {
  if (!Array.isArray(value)) return undefined;
  const items = value.map((item) => oneOf(item, platforms)).filter((item) => item !== undefined);
  return items.length > 0 ? items : undefined;
}

/** IDs of `value` that are in `known`, or undefined when none are. */
function refs(value: unknown, known: ReadonlySet<string>): string[] | undefined {
  const list = Array.isArray(value) ? value : [];
  const kept = list.filter((id): id is string => typeof id === 'string' && known.has(id));
  return kept.length > 0 ? kept : undefined;
}

function ref(value: unknown, known: ReadonlySet<string>): string | undefined {
  return typeof value === 'string' && known.has(value) ? value : undefined;
}

function nonEmpty<T>(items: T[]): T[] | undefined {
  return items.length > 0 ? items : undefined;
}

/** The contract types a bounded list as a union of tuples up to `max` items. */
function fitsTuple<R extends readonly unknown[]>(
  items: readonly R[number][],
  max: number,
): items is R {
  return items.length <= max;
}

/** The first `max` items as the contract's bounded list type, or undefined when empty. */
function upTo<R extends readonly unknown[]>(
  items: readonly R[number][],
  max: number,
): R | undefined {
  const kept = items.slice(0, max);
  return kept.length > 0 && fitsTuple<R>(kept, max) ? kept : undefined;
}

function upToOrEmpty<R extends readonly unknown[]>(items: readonly R[number][], max: number): R {
  const kept = items.slice(0, max);
  if (!fitsTuple<R>(kept, max)) throw new Error('Unreachable: the list was cut to its limit');
  return kept;
}

type Bounded<K extends keyof ContextSnapshotFields> = NonNullable<ContextSnapshotFields[K]>;

/** Spec 13 keys of a question; per-group answers are fields of every audience group. */
function questionKeys(fields: readonly Field[], perGroup: boolean): string[] {
  return fields.flatMap((field) =>
    perGroup && field.kind === 'list'
      ? field.fields
          .filter((child) => child.kind !== 'reference')
          .map((child) => `${field.key}[].${child.key}`)
      : [field.key],
  );
}

export function projectFields(content: VersionContent, allowed: Allowed): ProjectedFields {
  const answers = new Map<string, AnswerValue>();
  for (const section of content.sections)
    for (const question of section.questions)
      if (question.state === 'answered') answers.set(question.question_id, question.value);

  const missingContext: string[] = [];
  for (const section of strategySections)
    for (const question of section.questions)
      if (!answers.has(question.id))
        for (const key of questionKeys(question.fields, question.per_group))
          if (!missingContext.includes(key)) missingContext.push(key);

  const a = (questionId: string): Row => answers.get(questionId) ?? {};
  const fields: Mutable<ContextSnapshotFields> = {};
  const factFields = new Map<string, string[]>();
  const linkFact = (factId: string, key: string) => {
    const keys = factFields.get(factId) ?? [];
    if (!keys.includes(key)) keys.push(key);
    factFields.set(factId, keys);
  };

  // Basics
  fields['p.name.display'] = text(a('B1')['p.name.display']);
  fields['p.name.variants'] = nonEmpty(
    rows(a('B1')['p.name.variants']).flatMap((row) => {
      const spelling = text(row.spelling);
      const allowedChoice = oneOf(row.allowed, ['yes', 'no'] as const);
      return spelling && allowedChoice ? [{ spelling, allowed: allowedChoice === 'yes' }] : [];
    }),
  );
  fields['p.name.glossary'] = nonEmpty(
    rows(a('B1')['p.name.glossary']).flatMap((row) => {
      const name = text(row.name);
      const definition = text(row.definition);
      return name && definition
        ? [compact({ name, definition, write_as: text(row.write_as) })]
        : [];
    }),
  );
  fields['p.offer.oneliner'] = text(a('B2')['p.offer.oneliner']);
  fields['p.geo'] = texts(a('B2')['p.geo']);
  fields['p.offer.items'] = nonEmpty(
    rows(a('B3')['p.offer.items']).flatMap((row) => {
      const id = text(row.id);
      const name = text(row.name);
      const description = text(row.description);
      const status = oneOf(row.status, ['live', 'beta', 'planned'] as const);
      return id && name && description && status
        ? [compact({ id, name, description, status, link: text(row.link) })]
        : [];
    }),
  );

  // Section 3: audience groups, with the per-group answers merged in by row ID.
  const segments = new Map<string, Mutable<ContextSnapshotSegment>>();
  for (const row of rows(a('3.1')['s3.segments'])) {
    const id = text(row.id);
    const name = text(row.name);
    if (!id || !name) continue;
    const type = oneOf(row.type, [
      'business_customers',
      'individual_customers',
      'talent_or_collaborators',
      'partners',
      'other',
    ] as const);
    segments.set(id, compact({ id, name, type, description: text(row.description) }));
  }
  for (const row of rows(a('3.2')['s3.segments'])) {
    const segment = typeof row.segment === 'string' ? segments.get(row.segment) : undefined;
    if (!segment) continue;
    const functional = text(row['jobs.functional']);
    if (functional) segment.jobs = { functional };
    const pains = texts(row.pains);
    if (pains) segment.pains = pains;
  }
  for (const row of rows(a('3.3')['s3.segments'])) {
    const segment = typeof row.segment === 'string' ? segments.get(row.segment) : undefined;
    if (!segment) continue;
    const objections = texts(row.objections);
    if (objections) segment.objections = objections;
    const proof = texts(row.proof_needed);
    if (proof) segment.proof_needed = proof;
  }
  fields['s3.segments'] = upTo<Bounded<'s3.segments'>>([...segments.values()], 5);
  const segmentIds = new Set(segments.keys());

  // Section 4
  fields['s4.goals.business'] = texts(a('4.1')['s4.goals.business']);
  const objectives: ContextSnapshotObjective[] = rows(a('4.1')['s4.objectives']).flatMap((row) => {
    const id = text(row.id);
    const statement = text(row.statement);
    if (!id || !statement) return [];
    const target = compact({
      baseline: number(row.baseline),
      target: number(row.target),
      by: date(row.by),
    });
    return [
      compact({
        id,
        statement,
        metric: text(row.metric),
        baseline_target: Object.keys(target).length > 0 ? target : undefined,
        channel: platformList(row.channel),
      }),
    ];
  });
  fields['s4.objectives'] = nonEmpty(objectives);
  fields['s4.value_prop'] = text(a('4.2')['s4.value_prop']);
  fields['s4.differentiators'] = texts(a('4.2')['s4.differentiators']);
  fields['s4.positioning.category'] = text(a('4.2')['s4.positioning.category']);
  fields['s4.positioning.statement'] = text(a('4.2')['s4.positioning.statement']);
  fields['s4.rtb'] = nonEmpty(
    rows(a('4.3')['s4.rtb']).flatMap((row) => {
      const statement = text(row.statement);
      const factId = typeof row.fact_id === 'string' ? row.fact_id : undefined;
      if (!statement || !factId || !allowed.facts.has(factId)) return [];
      linkFact(factId, 's4.rtb');
      return [{ statement, fact_id: factId }];
    }),
  );
  const messages: ContextSnapshotMessage[] = rows(a('4.4')['s4.key_messages']).flatMap((row) => {
    const id = text(row.id);
    const message = text(row.message);
    return id && message
      ? [
          compact({
            id,
            message,
            supporting_sentence: text(row.supporting_sentence),
            audience: refs(row.audience, segmentIds),
          }),
        ]
      : [];
  });
  fields['s4.key_messages'] = nonEmpty(messages);
  const ctas: ContextSnapshotCta[] = rows(a('4.5')['s4.ctas']).flatMap((row) => {
    const id = text(row.id);
    const wording = text(row.wording);
    return id && wording
      ? [
          compact({
            id,
            wording,
            priority: oneOf(row.priority, ['primary', 'secondary'] as const),
            destination: text(row.destination),
            audience: refs(row.audience, segmentIds),
          }),
        ]
      : [];
  });
  fields['s4.ctas'] = nonEmpty(ctas);

  // Section 5
  fields['s5.voice.summary'] = text(a('5.1')['s5.voice.summary']);
  fields['s5.voice.traits'] = nonEmpty(
    rows(a('5.1')['s5.voice.traits']).flatMap((row) => {
      const trait = text(row.trait);
      const meaning = text(row.meaning);
      return trait && meaning
        ? [
            compact({
              trait,
              meaning,
              sounds_like: text(row.sounds_like),
              never_like: text(row.never_like),
            }),
          ]
        : [];
    }),
  );
  const dials = a('5.2')['s5.tone.dials'];
  if (isRow(dials)) {
    const humor = integer(dials.humor, 0, 100);
    const formality = integer(dials.formality, 0, 100);
    const respect = integer(dials.respect, 0, 100);
    const enthusiasm = integer(dials.enthusiasm, 0, 100);
    if (
      humor !== undefined &&
      formality !== undefined &&
      respect !== undefined &&
      enthusiasm !== undefined
    )
      fields['s5.tone.dials'] = { humor, formality, respect, enthusiasm };
  }
  const samples = (key: string) =>
    rows(a('5.3')[key]).flatMap((row) => {
      const sampleId = text(row.id);
      const platform = oneOf(row.platform, platforms);
      const sample = text(row.text);
      const reason = text(row.reason);
      return sampleId && platform && sample && reason
        ? [{ sample_id: sampleId, platform, text: sample, reason }]
        : [];
    });
  const golden = samples('s5.samples.golden');
  const offBrand = samples('s5.samples.offbrand');
  fields['s5.samples.golden'] = upTo<Bounded<'s5.samples.golden'>>(golden, 10);
  fields['s5.samples.offbrand'] = upTo<Bounded<'s5.samples.offbrand'>>(offBrand, 3);
  fields['s5.vocab.signature'] = texts(a('5.4')['s5.vocab.signature']);
  fields['s5.vocab.banned'] = texts(a('5.4')['s5.vocab.banned']);
  fields['s5.language.variety'] = text(a('5.4')['s5.language.variety']);
  fields['s5.claims.forbidden'] = texts(a('5.5')['s5.claims.forbidden']);
  const disclaimers = texts(a('5.5')['p.constraints.legal.disclaimers']);
  if (disclaimers) fields['p.constraints.legal'] = { disclaimers };
  fields['s5.topics.avoid'] = texts(a('5.5')['s5.topics.avoid']);
  const competitorPolicy = text(a('5.5')['p.constraints.competitor_policy']);
  if (competitorPolicy !== 'not_decided')
    fields['p.constraints.competitor_policy'] = competitorPolicy;
  fields['s5.length.per_channel'] = nonEmpty(
    rows(a('5.6')['s5.length.per_channel']).flatMap((row) => {
      const platform = oneOf(row.platform, platforms);
      const maxChars = integer(row.max_chars, 1);
      return platform && maxChars !== undefined ? [{ platform, max_chars: maxChars }] : [];
    }),
  );
  const emoji = a('5.6')['s5.style.emoji'];
  if (isRow(emoji)) {
    const maxPerPost = integer(emoji.max_per_post, 0);
    if (maxPerPost !== undefined)
      fields['s5.style.emoji'] = { allowed: texts(emoji.allowed) ?? [], max_per_post: maxPerPost };
  }
  const hashtags = a('5.6')['s5.hashtags'];
  if (isRow(hashtags)) {
    const max = integer(hashtags.max, 0);
    if (max !== undefined)
      fields['s5.hashtags'] = compact({
        max,
        branded: texts(hashtags.branded),
        placement: text(hashtags.placement),
      });
  }
  const pov = a('5.6')['s5.pov'];
  if (isRow(pov)) {
    const speaker = oneOf(pov.speaker, ['we', 'I', 'they'] as const);
    const reader = oneOf(pov.reader, ['you', 'third_person'] as const);
    if (speaker && reader) fields['s5.pov'] = { speaker, reader };
  }

  // Section 6: a file reference is sent only when the file is eligible for posts.
  fields['s6.mood.words'] = texts(a('6.1')['s6.mood.words']);
  fields['s6.mood.anti'] = texts(a('6.1')['s6.mood.anti']);
  const logos: ProjectedFields['logos'] = [];
  const files = new Set<string>();
  fields['s6.logos'] = nonEmpty(
    rows(a('6.2')['s6.logos']).flatMap((row) => {
      const fileId = typeof row.asset_id === 'string' ? row.asset_id : undefined;
      const assetId = fileId ? allowed.assets.get(fileId) : undefined;
      const variant = oneOf(row.variant, ['primary', 'reversed', 'icon', 'mono'] as const);
      if (!fileId || !assetId || !variant) return [];
      if (!files.has(fileId)) logos.push({ fileId, variant });
      files.add(fileId);
      return [compact({ asset_id: assetId, variant, allowed_uses: texts(row.allowed_uses) })];
    }),
  );
  fields['s6.colours'] = nonEmpty(
    rows(a('6.3')['s6.colours']).flatMap((row) => {
      const name = text(row.name);
      const role = oneOf(row.role, [
        'primary',
        'secondary',
        'accent',
        'neutral',
        'background',
        'text',
      ] as const);
      const hex =
        typeof row.hex === 'string' && /^#[0-9a-fA-F]{6}$/.test(row.hex) ? row.hex : undefined;
      return name && role ? [compact({ name, hex, role })] : [];
    }),
  );
  fields['s6.fonts'] = nonEmpty(
    rows(a('6.4')['s6.fonts']).flatMap((row) => {
      const family = text(row.family);
      const role = oneOf(row.role, ['headline', 'body', 'mono'] as const);
      const fileId = typeof row.asset_id === 'string' ? row.asset_id : undefined;
      const assetId = fileId ? allowed.assets.get(fileId) : undefined;
      if (fileId && assetId) files.add(fileId);
      return family && role ? [compact({ family, role, asset_id: assetId })] : [];
    }),
  );
  const imageryStyle = a('6.5')['s6.imagery.style'];
  fields['s6.imagery.style'] = texts(imageryStyle);
  fields['s6.imagery.people'] = text(a('6.5')['s6.imagery.people']);
  fields['s6.imagery.details'] = text(a('6.5')['s6.imagery.details']);
  fields['s6.ai.forbidden_motifs'] = texts(a('6.6')['s6.ai.forbidden_motifs']);
  fields['s6.ai.allowed_subjects'] = texts(a('6.6')['s6.ai.allowed_subjects']);
  fields['s6.ai.people_generation'] = oneOf(a('6.6')['s6.ai.people_generation'], [
    'yes',
    'no',
  ] as const);

  // Section 7
  const pillars: ContextSnapshotPillar[] = rows(a('7.1')['s7.pillars']).flatMap((row) => {
    const id = text(row.id);
    const name = text(row.name);
    return id && name
      ? [
          compact({
            id,
            name,
            purpose: text(row.purpose),
            audiences: refs(row.audiences, segmentIds),
            topics: texts(row.topics),
          }),
        ]
      : [];
  });
  fields['s7.pillars'] = upTo<Bounded<'s7.pillars'>>(pillars, 6);
  const ids = (items: ReadonlyArray<{ id: string }>) => new Set(items.map((item) => item.id));
  const objectiveIds = ids(objectives);
  const messageIds = ids(messages);
  const pillarIds = ids(pillars);
  const ctaIds = ids(ctas);
  const campaigns: ContextSnapshotCampaign[] = rows(a('7.2')['s7.campaigns']).flatMap((row) => {
    const id = text(row.id);
    const name = text(row.name);
    const objective = ref(row.objective, objectiveIds);
    return id && name && objective
      ? [
          compact({
            id,
            name,
            objective,
            key_message: ref(row.key_message, messageIds),
            pillars: refs(row.pillars, pillarIds),
            start_date: date(row.start_date),
            end_date: date(row.end_date),
            cta: ref(row.cta, ctaIds),
            channels: platformList(row.channels),
          }),
        ]
      : [];
  });
  fields['s7.campaigns'] = nonEmpty(campaigns);
  const channels = rows(a('7.3')['p.channels']);
  fields['p.channels'] = nonEmpty(
    channels.flatMap((row) => {
      const platform = oneOf(row.platform, platforms);
      return platform
        ? [
            compact({
              platform,
              handle: text(row.handle),
              url: text(row.url),
              language: 'en' as const,
              goal: text(row.goal),
            }),
          ]
        : [];
    }),
  );
  fields['s7.cadence'] = nonEmpty(
    channels.flatMap((row) => {
      const platform = oneOf(row.platform, platforms);
      const postsPerWeek = number(row.posts_per_week);
      return platform && postsPerWeek !== undefined && postsPerWeek >= 0
        ? [{ platform, posts_per_week: postsPerWeek }]
        : [];
    }),
  );

  return {
    fields: compact(fields),
    missingContext,
    factFields,
    voiceAnchors: {
      golden: upToOrEmpty<ContextSnapshotVoiceAnchors['golden']>(
        golden.map((sample) => ({ ...sample, language: 'en' as const })),
        2,
      ),
      off_brand: upToOrEmpty<ContextSnapshotVoiceAnchors['off_brand']>(
        offBrand.map((sample) => ({ ...sample, language: 'en' as const })),
        1,
      ),
    },
    logos,
    files,
  };
}
