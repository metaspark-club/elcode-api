import { isComplete } from '../src/strategy/question-fields.js';
import type { AnswerValue, Field, Question } from '../src/strategy/question-fields.js';

export type SampleVariant = 'initial' | 'edited';
export const SAMPLE_FACT_ID = '019a8f00-0000-7000-8000-000000000010';

export function rowId(key: string, index: number): string {
  return `${key.replace(/[^A-Za-z0-9_-]/g, '-')}-${String(index)}`.slice(0, 64);
}

export function sampleField(
  field: Field,
  questionId: string,
  variant: SampleVariant,
  factId = SAMPLE_FACT_ID,
  logoId?: string,
): unknown {
  const children = (fields: readonly Field[]): AnswerValue =>
    Object.fromEntries<unknown>(
      fields
        .map(
          (child) => [child.key, sampleField(child, questionId, variant, factId, logoId)] as const,
        )
        .filter(([, value]) => value !== undefined),
    );
  switch (field.kind) {
    case 'text':
      return (
        field.format === 'hex_colour'
          ? variant === 'edited'
            ? '#2B3C4D'
            : '#1A2B3C'
          : `${field.label} (${questionId}${variant === 'edited' ? ', edited' : ''})`
      ).slice(0, field.max_length);
    case 'choice':
      return (variant === 'edited' ? field.options.at(-1) : field.options[0])?.value;
    case 'multi_choice':
      return [field.options[0]?.value];
    case 'number':
      return field.integer && field.min === 0 && field.max === 100
        ? 70
        : Math.min(field.min ?? 1, field.max ?? Infinity);
    case 'date':
      return '2027-03-01';
    case 'text_list':
      return Array.from(
        { length: Math.min(Math.max(field.min_items, 1), field.max_items) },
        (_, i) => `${field.label} ${String(i + 1)}`.slice(0, field.item_max_length),
      );
    case 'list':
      return Array.from(
        { length: Math.min(Math.max(field.min_items, 1), field.max_items) },
        (_, i) => ({
          id: rowId(field.key, i + 1),
          ...children(field.fields),
        }),
      );
    case 'group':
      return children(field.fields);
    case 'reference':
      return field.multiple ? [rowId(field.target.field_key, 1)] : rowId(field.target.field_key, 1);
    case 'fact':
      return factId;
    case 'asset':
      return field.accepts === 'image' ? logoId : undefined;
  }
}

export function sampleAnswer(
  question: Question,
  variant: SampleVariant = 'initial',
  factId = SAMPLE_FACT_ID,
  logoId?: string,
): AnswerValue {
  return Object.fromEntries<unknown>(
    question.fields
      .map(
        (field) => [field.key, sampleField(field, question.id, variant, factId, logoId)] as const,
      )
      .filter(([, value]) => value !== undefined),
  );
}

export function answerable(question: Question): boolean {
  return isComplete(question, sampleAnswer(question, 'initial', SAMPLE_FACT_ID, SAMPLE_FACT_ID));
}
