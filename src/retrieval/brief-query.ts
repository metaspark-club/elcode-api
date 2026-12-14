import { briefReferences } from '../content/brief.rules.js';
import type { BriefReferenceField, BriefSelection } from '../content/brief.rules.js';
import { strategyQuestions } from '../strategy/question-catalog.js';
import type { Field } from '../strategy/question-fields.js';
import type { VersionContent } from '../strategy/strategy-package.rules.js';

type Row = Record<string, unknown>;
const isRow = (value: unknown): value is Row =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Text that says where something is, not what it is about. */
const notMatched = new Set(['destination', 'where_heard']);

/** The written text of a row, in field order: no IDs, choices, dates or links. */
function rowTexts(row: Row, fields: readonly Field[]): string[] {
  return fields.flatMap((field): string[] => {
    if (notMatched.has(field.key)) return [];
    const value = row[field.key];
    switch (field.kind) {
      case 'text':
        return typeof value === 'string' ? [value] : [];
      case 'text_list':
        return Array.isArray(value) ? value.filter((item) => typeof item === 'string') : [];
      case 'list':
        return Array.isArray(value)
          ? value.filter(isRow).flatMap((child) => rowTexts(child, field.fields))
          : [];
      default:
        return [];
    }
  });
}

/**
 * The text a brief is matched by (D-48): the wording of the rows it picked in its published
 * package version, with what sections 3.2 and 3.3 say about the chosen audience.
 */
export function briefQuery(content: VersionContent, selection: BriefSelection): string {
  const answered = content.sections
    .flatMap((section) => section.questions)
    .filter((question) => question.state !== 'decide_later');
  const texts = (Object.keys(briefReferences) as BriefReferenceField[]).flatMap((reference) => {
    const id = selection[reference];
    if (id === null) return [];
    const { fieldKey } = briefReferences[reference];
    return answered.flatMap((question) => {
      const rows = question.value[fieldKey];
      const field = strategyQuestions
        .find((known) => known.id === question.question_id)
        ?.fields.find((known) => known.key === fieldKey);
      if (!Array.isArray(rows) || field?.kind !== 'list') return [];
      return (rows as unknown[])
        .filter(isRow)
        .filter((row) => row.id === id || row.segment === id)
        .flatMap((row) => rowTexts(row, field.fields));
    });
  });
  return [...new Set(texts.map((text) => text.trim()).filter((text) => text !== ''))].join('\n');
}
