import { factTypes } from '../knowledge/facts.rules.js';
import { containsPrice } from '../knowledge/price-text.js';
import { strategySections } from './question-catalog.js';
import { hasAnswerContent } from './question-fields.js';
import type { AnswerState, AnswerValue, Field } from './question-fields.js';
import type { PackageContent } from './strategy-package.rules.js';

type QuestionSnapshot = PackageContent['sections'][number]['questions'][number];
/** A fact as exported: the frozen snapshot plus its live re-check state. */
export interface ExportFact {
  id: string;
  status: 'confirmed' | 'unconfirmed' | 'retired';
  statement: string;
  type: string;
  public_use: 'yes' | 'internal' | 'conditional';
  condition: string | null;
  valid_from: string | null;
  valid_to: string | null;
  support_level: string;
  needs_recheck: boolean;
}
export interface ExportFactSource {
  file: string;
  version: number;
  passageLabel?: string;
  page?: number | null;
  heading?: string | null;
  quote?: string;
}

interface StrategyExport {
  brandName: string;
  version: { number: number; publishedAt: Date } | null;
  generatedAt: Date;
  /** Today's date in the workspace timezone (D-32), for the Expired and Not yet valid notes. */
  today: string;
  content: Pick<PackageContent, 'sections' | 'gaps'> & { facts?: readonly ExportFact[] };
  sources?: ReadonlyMap<string, ExportFactSource>;
  sourceRestricted?: ReadonlySet<string>;
}

const states: Record<AnswerState, string> = {
  answered: 'Answered',
  decide_later: '_Decide later_',
  empty: 'Empty',
  suggested: 'Suggested',
  conflict: 'Conflict',
};

const lineBreak = /\r\n|[\n\r\u0085\u2028\u2029]/u;

function escapeText(text: string): string {
  // Markdown renderers may autolink bare web and email addresses by design.
  return text.replace(/[\\`*_[\]<>&#~|]/gu, '\\$&');
}

function escapeLineStart(text: string): string {
  return text.replace(/^([ \t]*\d*)([-+=.)])/u, '$1\\$2');
}

function normalizeLines(text: string, separator: string): string {
  return text
    .split(lineBreak)
    .map((line) => line.trim())
    .join(separator)
    .trim();
}

function inlineText(text: string): string {
  return escapeText(normalizeLines(text, ' '));
}

function isRecord(value: unknown): value is AnswerValue {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function hasStrategyAnswers(content: Pick<PackageContent, 'sections'>): boolean {
  return content.sections.some((section) =>
    section.questions.some(({ value }) => hasAnswerContent(value)),
  );
}

function referenceLabel(
  field: Extract<Field, { kind: 'reference' }>,
  id: string,
  answers: ReadonlyMap<string, QuestionSnapshot>,
): string {
  const rows = answers.get(field.target.question_id)?.value[field.target.field_key];
  if (Array.isArray(rows)) {
    const row: unknown = rows.find((row: unknown) => isRecord(row) && row.id === id);
    if (isRecord(row)) {
      // The catalog's referenced lists all have a human-readable name, statement, message or CTA.
      const label = row.name ?? row.statement ?? row.message ?? row.wording;
      if (typeof label === 'string' && normalizeLines(label, ' ')) return label;
    }
  }
  return 'Unresolved reference';
}

function renderField(
  field: Field,
  value: unknown,
  answers: ReadonlyMap<string, QuestionSnapshot>,
  indent = '',
): string[] {
  const label = indent + '- **' + field.label;
  const children = (fields: readonly Field[], value: AnswerValue, padding: string) =>
    fields.flatMap((child) => renderField(child, value[child.key], answers, padding));

  if (field.kind === 'asset' || value === null || value === undefined) return [];
  if (field.kind === 'group' && isRecord(value)) {
    const lines = children(field.fields, value, indent + '  ');
    return lines.length ? [label + '**', ...lines] : [];
  }
  if (field.kind === 'list' && Array.isArray(value)) {
    const rows = value.flatMap((row: unknown) => {
      if (!isRecord(row)) return [];
      const [first, ...rest] = children(field.fields, row, indent + '     ');
      return first ? [indent + '  1. ' + first.slice(indent.length + 7), ...rest] : [];
    });
    return rows.length ? [label + '**', ...rows] : [];
  }

  const stringValue = (value: string) => {
    if (field.kind === 'choice' || field.kind === 'multi_choice')
      return field.options.find((option) => option.value === value)?.label ?? value;
    if (field.kind === 'reference') return referenceLabel(field, value, answers);
    return value;
  };
  const strings = (Array.isArray(value) ? value : [value]).flatMap((item: unknown) => {
    if (typeof item === 'number') return [String(item)];
    if (typeof item !== 'string' || !normalizeLines(item, ' ')) return [];
    const rendered = inlineText(stringValue(item));
    return rendered ? [rendered] : [];
  });
  const [first] = strings;
  if (first === undefined) return [];
  return Array.isArray(value)
    ? [label + '**', ...strings.map((item) => indent + '  - ' + escapeLineStart(item))]
    : [label + ':** ' + first];
}

function renderFacts(input: StrategyExport) {
  const facts = (input.content.facts ?? []).filter((fact) => {
    return (
      fact.status === 'confirmed' &&
      normalizeLines(fact.statement, ' ') !== '' &&
      factTypes.some((type) => type === fact.type) &&
      !containsPrice(fact.statement, fact.condition, input.sources?.get(fact.id)?.quote)
    );
  });
  const groups = [
    { use: 'yes', heading: 'Public' },
    { use: 'conditional', heading: 'Only with a condition' },
    { use: 'internal', heading: 'Internal only' },
    { use: 'restricted', heading: 'Source restricted' },
  ] as const;
  const today = input.today;
  const lines = ['## Facts', ''];
  if (facts.length === 0) return [...lines, 'No confirmed facts.', ''];
  for (const { use, heading } of groups) {
    const entries = facts.filter(
      (fact) => (input.sourceRestricted?.has(fact.id) ? 'restricted' : fact.public_use) === use,
    );
    if (!entries.length) continue;
    lines.push('### ' + heading, '');
    for (const fact of entries) {
      const source = input.sources?.get(fact.id);
      lines.push('- **Statement:** ' + inlineText(fact.statement));
      lines.push('  - **Fact ID:** ' + inlineText(fact.id));
      lines.push('  - **Type:** ' + fact.type.replaceAll('_', ' '));
      lines.push('  - **Support level:** ' + inlineText(fact.support_level));
      if (use === 'internal') lines.push('  - **Do not use in public content.**');
      if (use === 'restricted')
        lines.push('  - **Source restricted. Do not use in public content.**');
      const condition = inlineText(fact.condition ?? '');
      if (fact.public_use === 'conditional' && condition)
        lines.push('  - **Condition:** ' + condition);
      if (fact.valid_from) lines.push('  - **Valid from:** ' + inlineText(fact.valid_from));
      if (fact.valid_to) lines.push('  - **Valid until:** ' + inlineText(fact.valid_to));
      if (fact.valid_to && fact.valid_to < today) lines.push('  - **Expired.**');
      if (fact.valid_from && fact.valid_from > today) lines.push('  - **Not yet valid.**');
      if (fact.needs_recheck) lines.push('  - **Needs re-check.**');
      lines.push(
        source
          ? '  - **Source:** ' + inlineText(source.file) + ', version ' + String(source.version)
          : use === 'restricted'
            ? '  - **Source:** Unavailable'
            : '  - **Source:** User statement',
      );
      if (source?.passageLabel) lines.push('  - **Passage:** ' + inlineText(source.passageLabel));
      if (source?.page) lines.push('  - **Page:** ' + String(source.page));
      const heading = inlineText(source?.heading ?? '');
      if (heading) lines.push('  - **Source heading:** ' + heading);
      const quote = normalizeLines(source?.quote ?? '', '\n');
      if (quote) {
        lines.push(
          '  - **Exact quote**',
          ...quote
            .split('\n')
            .map((line) => (line ? '    > ' + escapeLineStart(escapeText(line)) : '    >')),
        );
      }
    }
    lines.push('');
  }
  return lines;
}

export function renderBrandStrategy(input: StrategyExport): string {
  const lines = ['# Brand strategy', ''];
  if (!input.version) lines.push('> **Draft, not published**', '');
  lines.push('- **Brand:** ' + inlineText(input.brandName));
  lines.push('- **Version:** ' + (input.version ? String(input.version.number) : 'Draft'));
  if (input.version) lines.push('- **Published:** ' + input.version.publishedAt.toISOString());
  lines.push('- **Generated:** ' + input.generatedAt.toISOString(), '');

  const sections = new Map(input.content.sections.map((section) => [section.section_id, section]));
  const answers = new Map(
    input.content.sections.flatMap((section) => section.questions.map((q) => [q.question_id, q])),
  );
  const frozenGaps = new Set(input.content.gaps);
  const gaps: string[] = [];
  for (const [index, section] of strategySections.entries()) {
    const title = index === 0 ? section.title : String(index) + '. ' + section.title;
    const review = sections.get(section.id)?.review;
    lines.push('## ' + title, '');
    if (index !== 0) {
      const status = review
        ? review.with_gaps
          ? 'Reviewed with gaps'
          : 'Reviewed'
        : 'Not reviewed';
      lines.push('**Review:** ' + status, '');
    }
    for (const question of section.questions) {
      const answer = answers.get(question.id);
      const state = answer?.state ?? 'empty';
      const values = question.fields.flatMap((field) =>
        renderField(field, answer?.value[field.key], answers),
      );
      const keys = question.fields.map(({ key }) => '\x60' + key + '\x60');
      lines.push('### ' + question.id + ' ' + escapeText(question.prompt), '');
      lines.push('- **Fields:** ' + keys.join(', '), '- **State:** ' + states[state]);
      lines.push(...(values.length ? values : ['- **Answer:** —']), '');
      if (state === 'empty' || state === 'decide_later' || frozenGaps.has(question.id))
        gaps.push(
          '- **' + question.id + '** ' + escapeText(question.prompt) + ' — ' + states[state],
        );
    }
  }
  lines.push('## Known gaps', '', ...(gaps.length ? gaps : ['None.']), '');
  lines.push(
    ...renderFacts(input),
    '---',
    '',
    'This is a readable export. Content generation uses the JSON context snapshot.',
    '',
  );
  return lines.join('\n');
}
