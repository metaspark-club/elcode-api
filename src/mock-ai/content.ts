import { fixtures, validateOperationOutput } from '@elcode-org/contracts';
import type {
  ContentClarifyOutput,
  ContentGenerateCaptionsAudit,
  ContentGenerateCaptionsInput,
  ContentGenerateCaptionsOutput,
  ContentGenerateCaptionsOutputClarifyingQuestion,
  ContentGenerateCaptionsOutputNeedsInput,
  ContentGenerateCaptionsOutputProposals,
  ContentGenerateCaptionsPassingAudit,
  ContentGenerateVisualDraftInput,
  ContentGenerateVisualDraftOutput,
  ContentInterpretFeedbackInput,
  ContentInterpretFeedbackOutput,
  ContentRegenerateBackgroundInput,
  ContentRegenerateBackgroundOutput,
  ContentRemoveBackgroundOutput,
  ContentRewriteCaptionFieldInput,
  ContentRewriteCaptionFieldOutput,
  ContextSnapshotFact,
  OperationType,
  SchemaName,
} from '@elcode-org/contracts';
import {
  cutoutPrefix,
  generatedAssetId,
  generateVisualDraft,
} from '../designs/visual-draft.rules.js';
import { designAiTypes } from '../designs/design-ai.rules.js';

// Pure builders from a text content operation's input to its output (D-36). The brief IDs,
// platform, format, language and cited facts come from the input; everything else comes from the
// contract's output fixture. A `mock:<scenario>` marker in the captions request text picks one of
// the contract's caption variants.

export const contentOperationTypes = [
  'content.generate_captions',
  'content.rewrite_caption_field',
  generateVisualDraft,
  designAiTypes.comment,
  designAiTypes.background,
  designAiTypes.remove_background,
  'content.clarify',
] as const;
export type ContentOperationType = (typeof contentOperationTypes)[number];

const captionVariants = {
  happy_path: 'happy-path',
  clarifying_question: 'clarifying-question',
  needs_input: 'needs-input',
  two_candidates: 'two-valid-candidates',
  unsupported_claim_removed: 'unsupported-claim-removed',
} as const;
type CaptionScenario = keyof typeof captionVariants;
const MARKER = /\bmock:([a-z_]+)/;

/** An output fixture, checked against the operation's schema. */
function loadFixture(type: ContentOperationType, name: SchemaName, variant: string): unknown {
  const fixture = fixtures[name]?.valid[variant];
  if (fixture === undefined || !validateOperationOutput(type, fixture).valid) {
    throw new Error(`Missing or invalid ${name} ${variant} fixture`);
  }
  return fixture;
}

const captionOutput = (variant: string) =>
  loadFixture(
    'content.generate_captions',
    'content-generate-captions-output',
    variant,
  ) as ContentGenerateCaptionsOutput;

// Checked once when the mock starts, so a bad contracts package fails at startup.
const templates = {
  captions: Object.fromEntries(
    Object.entries(captionVariants).map(([scenario, variant]) => [
      scenario,
      captionOutput(variant),
    ]),
  ) as Record<CaptionScenario, ContentGenerateCaptionsOutput>,
  rewrite: loadFixture(
    'content.rewrite_caption_field',
    'content-rewrite-caption-field-output',
    'happy-path',
  ) as ContentRewriteCaptionFieldOutput,
  visual: loadFixture(
    generateVisualDraft,
    'content-generate-visual-draft-output',
    'happy-path',
  ) as ContentGenerateVisualDraftOutput,
  feedback: loadFixture(
    designAiTypes.comment,
    'content-interpret-feedback-output',
    'happy-path',
  ) as ContentInterpretFeedbackOutput,
  background: loadFixture(
    designAiTypes.background,
    'content-regenerate-background-output',
    'happy-path',
  ) as ContentRegenerateBackgroundOutput,
  backgroundFallback: loadFixture(
    designAiTypes.background,
    'content-regenerate-background-output',
    'solid-background-fallback',
  ) as ContentRegenerateBackgroundOutput,
  cutout: loadFixture(
    designAiTypes.remove_background,
    'content-remove-background-output',
    'happy-path',
  ) as ContentRemoveBackgroundOutput,
  clarify: loadFixture(
    'content.clarify',
    'content-clarify-output',
    'happy-path',
  ) as ContentClarifyOutput,
};

function captionScenario(input: ContentGenerateCaptionsInput): CaptionScenario {
  const text = [input.revision_instructions, 'user_request' in input ? input.user_request : '']
    .filter((part) => part !== undefined)
    .join(' ');
  const name = MARKER.exec(text)?.[1];
  return name !== undefined && Object.hasOwn(captionVariants, name)
    ? (name as CaptionScenario)
    : 'happy_path';
}

/** The rows of a snapshot list field that are objects. */
function rowsOf(fields: object, key: string): object[] {
  const rows: unknown = Object.entries(fields).find(([name]) => name === key)?.[1];
  return Array.isArray(rows)
    ? rows.filter((row: unknown): row is object => typeof row === 'object' && row !== null)
    : [];
}

/** The `id` of the first row of a snapshot list field, if it has one. */
function firstRowId(fields: object, key: string): string | undefined {
  const [row] = rowsOf(fields, key);
  return row && 'id' in row && typeof row.id === 'string' ? row.id : undefined;
}

/** The wording of a 4.4 CTA row, if the snapshot holds it. */
function ctaWording(fields: object, ctaId: string): string | undefined {
  const row = rowsOf(fields, 's4.ctas').find((cta) => 'id' in cta && cta.id === ctaId);
  return row && 'wording' in row && typeof row.wording === 'string' ? row.wording : undefined;
}

/** The IDs the request gives, and those a resolved brief needs, from the brief or the package. */
function briefIds(input: ContentGenerateCaptionsInput) {
  const given = 'brief' in input ? input.brief : undefined;
  const fields = input.snapshot.fields;
  return {
    platform: given?.platform ?? null,
    format: given?.format ?? null,
    segment_id: given?.segment_id ?? null,
    pillar_id: given?.pillar_id ?? null,
    campaign_id: given?.campaign_id ?? null,
    objective_id: given?.objective_id ?? null,
    cta_id: given?.cta_id ?? null,
    resolved: {
      segment_id: given?.segment_id ?? firstRowId(fields, 's3.segments'),
      pillar_id: given?.pillar_id ?? firstRowId(fields, 's7.pillars'),
      objective_id: given?.objective_id ?? firstRowId(fields, 's4.objectives'),
      message_id: firstRowId(fields, 's4.key_messages'),
      // A structured brief may choose no CTA (D-33); only an open request leaves it to the AI.
      cta_id: given ? (given.cta_id ?? null) : (firstRowId(fields, 's4.ctas') ?? null),
    },
  };
}

type Intent =
  | ContentGenerateCaptionsOutputProposals['intent']
  | ContentGenerateCaptionsOutputClarifyingQuestion['intent'];

function applyIntent(intent: Intent, input: ContentGenerateCaptionsInput) {
  const ids = briefIds(input);
  // A field the template asks about stays unresolved, as in the fixture's question.
  const asked = new Set(intent.ambiguities.map((ambiguity) => ambiguity.field));
  intent.platform = asked.has('platform') ? null : ids.platform;
  intent.format = asked.has('format') ? null : ids.format;
  intent.language = input.language;
  intent.segment_id = ids.segment_id;
  intent.pillar_id = ids.pillar_id;
  intent.campaign_id = ids.campaign_id;
  intent.objective_id = ids.objective_id;
  intent.cta_id = ids.cta_id;
}

/** The fact an audited claim cites; price and belief claims cite none. */
const citedFact = (claim: object): string[] =>
  'fact_id' in claim && typeof claim.fact_id === 'string' ? [claim.fact_id] : [];

/** Every fact ID the template's claims and angles cite, in first-seen order. */
function templateFacts(output: ContentGenerateCaptionsOutputProposals): string[] {
  const audits: (ContentGenerateCaptionsAudit | ContentGenerateCaptionsPassingAudit)[] = [
    ...output.audits,
    ...(output.prior_audits ?? []),
  ];
  return [
    ...new Set([
      ...output.candidates.flatMap((c) => c.claims_used.map((claim) => claim.fact_id)),
      ...audits.flatMap((audit) => audit.claims.flatMap(citedFact)),
      ...output.brief.angles.flatMap((angle) => angle.allowed_fact_ids),
    ]),
  ];
}

/** Moves the template's fact claims onto the input's ledger facts, or drops them without any. */
function applyFacts(output: ContentGenerateCaptionsOutputProposals, ledger: ContextSnapshotFact[]) {
  const ids = templateFacts(output);
  const factFor = new Map(ids.map((id, index) => [id, ledger[index % ledger.length]]));
  // Each candidate's claim spans, and the statement that replaces each (empty: removed).
  const spans = new Map(
    output.candidates.map((candidate) => [
      candidate.angle_id,
      candidate.claims_used.map(
        (claim) => [claim.text_span, factFor.get(claim.fact_id)?.statement ?? ''] as const,
      ),
    ]),
  );
  const rewrite = (candidateId: string, text: string) => {
    let result = text;
    for (const [span, statement] of spans.get(candidateId) ?? [])
      result = result.replaceAll(span, statement);
    // A removed sentence leaves an empty paragraph behind.
    return result.replace(/\n{3,}/g, '\n\n').trim();
  };

  for (const candidate of output.candidates) {
    candidate.caption = rewrite(candidate.angle_id, candidate.caption);
    candidate.char_count = candidate.caption.length;
    candidate.claims_used = candidate.claims_used.flatMap((claim) => {
      const fact = factFor.get(claim.fact_id);
      return fact ? [{ fact_id: fact.fact_id, text_span: fact.statement }] : [];
    });
  }
  const audits: (ContentGenerateCaptionsAudit | ContentGenerateCaptionsPassingAudit)[] = [
    ...output.audits,
    ...(output.prior_audits ?? []),
  ];
  for (const audit of audits) {
    audit.claims = audit.claims.flatMap((claim) => {
      const [cited] = citedFact(claim);
      if (cited === undefined) return [claim];
      const fact = factFor.get(cited);
      return fact
        ? [{ ...claim, fact_id: fact.fact_id, span: rewrite(audit.candidate, claim.span) }]
        : [];
    });
  }
  for (const angle of output.brief.angles) {
    angle.allowed_fact_ids = [
      ...new Set(angle.allowed_fact_ids.flatMap((id) => factFor.get(id)?.fact_id ?? [])),
    ];
  }
  if (ledger.length === 0) output.evidence_selection.selected = [];
  for (const item of output.evidence_selection.selected)
    item.id = factFor.get(item.id)?.fact_id ?? item.id;
}

function proposals(
  template: ContentGenerateCaptionsOutputProposals,
  input: ContentGenerateCaptionsInput,
): ContentGenerateCaptionsOutputProposals {
  const output = structuredClone(template);
  applyIntent(output.intent, input);
  const { resolved } = briefIds(input);
  output.brief.segment_id = resolved.segment_id ?? output.brief.segment_id;
  output.brief.pillar_id = resolved.pillar_id ?? output.brief.pillar_id;
  output.brief.objective_id = resolved.objective_id ?? output.brief.objective_id;
  output.brief.message_id = resolved.message_id ?? output.brief.message_id;
  output.brief.cta_id = resolved.cta_id;
  const cta = resolved.cta_id === null ? null : ctaWording(input.snapshot.fields, resolved.cta_id);
  for (const candidate of output.candidates) {
    candidate.cta_id = resolved.cta_id;
    candidate.cta = cta === undefined ? candidate.cta : cta;
    candidate.language = input.language;
  }
  applyFacts(output, input.snapshot.fact_ledger);
  return output;
}

function generateCaptions(input: ContentGenerateCaptionsInput): ContentGenerateCaptionsOutput {
  const template = templates.captions[captionScenario(input)];
  if ('candidates' in template) return proposals(template, input);
  if ('intent' in template) {
    const output = structuredClone(template);
    applyIntent(output.intent, input);
    return output;
  }
  const output: ContentGenerateCaptionsOutputNeedsInput = structuredClone(template);
  const [first, ...rest] = input.snapshot.missing_context;
  if (first !== undefined) output.needs_input = [first, ...rest];
  return output;
}

/** The text cut to at most `max` characters, at a word boundary where there is one. */
function fit(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const space = cut.lastIndexOf(' ');
  const word = space > 0 ? cut.slice(0, space).trimEnd() : '';
  return word.length > 0 ? word : cut;
}

function rewriteCaptionField(
  input: ContentRewriteCaptionFieldInput,
): ContentRewriteCaptionFieldOutput {
  const output = structuredClone(templates.rewrite);
  for (const option of output.options) {
    option.text = fit(option.text, input.max_chars);
    option.claims_used = [];
  }
  for (const audit of output.audits) audit.claims = [];
  return output;
}

export function visualScenario(input: ContentGenerateVisualDraftInput) {
  return MARKER.exec(input.approved_caption.caption)?.[1];
}

export function editScenario(input: object) {
  const value =
    'comment' in input ? input.comment : 'constraint_text' in input ? input.constraint_text : null;
  return typeof value === 'string' ? MARKER.exec(value)?.[1] : undefined;
}

function interpretFeedback(input: ContentInterpretFeedbackInput): ContentInterpretFeedbackOutput {
  const output = structuredClone(templates.feedback);
  const target = editScenario(input);
  const headline = input.design_summary.find(({ role }) => role === 'headline');
  const layer = headline ?? input.design_summary[0];
  const { routing } = output;
  routing.remember = input.remember_ticked;
  routing.scope = routing.remember ? 'remember' : 'this_post';
  if (!routing.remember) routing.rule_candidate = null;
  routing.constraint_text = input.comment;
  if (target === 'text_field' || target === 'caption' || target === 'background') {
    routing.target = target;
    routing.layer_role =
      target === 'text_field' ? 'headline' : target === 'background' ? 'background' : null;
  } else if (target === 'ambiguous' || !layer) {
    routing.target = 'ambiguous';
    routing.layer_role = null;
    routing.confidence = 0.4;
    routing.clarifying_question = 'Which part of the design should change?';
  } else {
    routing.layer_role = headline ? 'headline' : 'background';
    output.property_patch = {
      layer_id: layer.layer_id,
      set: layer.type === 'text' ? { font_size: 64 } : { opacity: 0.8 },
    };
  }
  if (routing.target !== 'parameter') {
    routing.changes = [];
    output.property_patch = null;
  }
  return output;
}

export function buildBackgroundOutput(
  input: ContentRegenerateBackgroundInput,
  brandId: string,
  operationId: string,
) {
  const scenario = editScenario(input);
  const output = structuredClone(
    scenario === 'fallback' ? templates.backgroundFallback : templates.background,
  );
  const [background] = output.design_document.layers;
  const design = structuredClone(input.design_document);
  const [original] = design.layers;
  const prefix = scenario === 'bad_key' ? 'another-brand' : brandId;
  const ids = new Map<string, string>();
  for (const asset of output.generated_assets) {
    asset.s3_key = `generated/${prefix}/${operationId}/seed_${String(asset.seed)}_upscaled.png`;
    const id = generatedAssetId(asset.s3_key);
    ids.set(asset.asset_id, id);
    asset.asset_id = id;
  }
  output.background_candidates.forEach((candidate, index) => {
    const id = ids.get(candidate);
    if (!id) throw new Error('Expected a generated asset for the fixture background');
    output.background_candidates[index] = id;
  });
  const first = output.background_candidates[0];
  if (background.type === 'image' && first) background.props.asset_id = first;
  design.layers[0] = { ...background, id: original.id, bbox: original.bbox };
  output.design_document = design;
  return output;
}

export function buildRemoveBackgroundOutput(brandId: string, operationId: string) {
  const output = structuredClone(templates.cutout);
  const key = `${cutoutPrefix(brandId)}${operationId}/mask.png`;
  output.mask_asset.s3_key = key;
  output.mask_asset.asset_id = generatedAssetId(key);
  return output;
}

export function buildVisualDraftOutput(
  input: ContentGenerateVisualDraftInput,
  brandId: string,
  operationId: string,
) {
  const output = structuredClone(templates.visual);
  const design = output.design_document;
  const scenario = visualScenario(input);
  design.post_id = input.approved_caption.post_id;
  design.language = input.language;
  design.canvas.template = input.template_preference ?? design.canvas.template;
  design.tokens_ref = `pkg_${String(input.snapshot.package_version)}`;

  const [background] = design.layers;
  if (background.type !== 'image') throw new Error('Expected the fixture background image');
  const file = input.selected_asset_ids[0];
  if (input.background_mode === 'generate') {
    const ids = new Map<string, string>();
    const prefix = scenario === 'bad_key' ? 'another-brand' : brandId;
    for (const asset of output.generated_assets) {
      asset.s3_key = `generated/${prefix}/${operationId}/seed_${String(asset.seed)}_upscaled.png`;
      const id = generatedAssetId(asset.s3_key);
      ids.set(asset.asset_id, id);
      asset.asset_id = id;
    }
    for (const score of output.vision_scores) {
      const id = ids.get(score.asset_id);
      if (!id) throw new Error('Expected a generated asset for the fixture vision score');
      score.asset_id = id;
    }
    const [first, second] = output.generated_assets;
    if (!first || !second) throw new Error('Expected two generated assets in the visual fixture');
    output.background_candidates = [first.asset_id, second.asset_id];
    background.props.asset_id = first.asset_id;
  } else {
    output.generated_assets = [];
    output.vision_scores = [];
    output.background_candidates = [];
    if (input.background_mode === 'asset' && file) {
      background.props.asset_id = file;
    } else {
      design.layers[0] = {
        ...background,
        type: 'shape',
        role: 'background',
        props: { kind: 'rect', fill: '#D9D9D9', opacity: 1 },
      };
    }
  }

  const headline = input.approved_caption.caption
    .split(/\r?\n/u)
    .find((line) => line.trim())
    ?.trim()
    .slice(0, 500);
  if (headline) {
    output.poster_copy = {
      slots: {
        headline: {
          text: headline,
          source_span: headline,
          modified: false,
          meaning_risk: 'none',
          review_required: false,
        },
        subhead: null,
        cta: null,
        tag: null,
      },
      total_words: headline.split(/\s+/u).length,
      meaning_risk: 'none',
      notes: '',
    };
  }
  const foreignAsset =
    scenario === 'foreign_asset'
      ? /\basset_[a-f0-9-]{36}\b/.exec(input.approved_caption.caption)?.[0]
      : undefined;
  const logo = foreignAsset ?? input.snapshot.retrieval_candidates.logos[0]?.asset_id;
  const [base, ...overlays] = design.layers;
  const kept = overlays.filter((layer) => layer.role !== 'cta' && (layer.role !== 'logo' || logo));
  design.layers = [base, ...kept];
  for (const layer of kept) {
    if (layer.type === 'image' && layer.role === 'logo' && logo) layer.props.asset_id = logo;
    if (layer.type === 'text' && layer.role === 'headline' && headline) layer.props.text = headline;
  }
  const photo = input.photo_sources?.[0];
  if (
    photo &&
    input.background_mode === 'generate' &&
    design.canvas.template === 'template_cutout_hero_v1'
  ) {
    const { mask_asset } = buildRemoveBackgroundOutput(brandId, operationId);
    output.generated_assets.push(mask_asset);
    design.layers.splice(1, 0, {
      ...background,
      id: 'mock-cutout',
      role: 'cutout',
      bbox: { x: 360, y: 0, w: 720, h: 1350 },
      props: {
        asset_id: photo.asset_id,
        mask_asset_id: mask_asset.asset_id,
        fit: 'contain',
        opacity: 1,
      },
    });
  }
  output.alt_text = 'An editable graphic with a headline from the approved caption.';
  return output;
}

export function isContentOperation(type: OperationType): type is ContentOperationType {
  return (contentOperationTypes as readonly string[]).includes(type);
}

/** The operation's output, built from an input that already passed schema validation. */
export function buildContentOutput(
  type: Exclude<
    ContentOperationType,
    | typeof generateVisualDraft
    | typeof designAiTypes.background
    | typeof designAiTypes.remove_background
  >,
  input: object,
): object {
  switch (type) {
    case 'content.generate_captions':
      return generateCaptions(input as ContentGenerateCaptionsInput);
    case 'content.rewrite_caption_field':
      return rewriteCaptionField(input as ContentRewriteCaptionFieldInput);
    case designAiTypes.comment:
      return interpretFeedback(input as ContentInterpretFeedbackInput);
    case 'content.clarify':
      return structuredClone(templates.clarify);
  }
}
