import { z } from 'zod';
import { uuid } from '../ai-integration/operations.schemas.js';
import type { SourceKind } from '../sources/sources.rules.js';

export const answerStates = ['empty', 'answered', 'decide_later', 'suggested', 'conflict'] as const;
export type AnswerState = (typeof answerStates)[number];

export interface ChoiceOption {
  value: string;
  label: string;
}
interface FieldBase {
  key: string;
  label: string;
  required: boolean;
}
export type Field =
  | (FieldBase & {
      kind: 'text';
      max_length: number;
      multiline: boolean;
      format: 'plain' | 'hex_colour';
    })
  | (FieldBase & { kind: 'choice'; options: readonly ChoiceOption[]; default: string | null })
  | (FieldBase & { kind: 'multi_choice'; options: readonly ChoiceOption[] })
  | (FieldBase & { kind: 'number'; min: number | null; max: number | null; integer: boolean })
  | (FieldBase & { kind: 'date' })
  | (FieldBase & {
      kind: 'text_list';
      min_items: number;
      max_items: number;
      item_max_length: number;
    })
  | (FieldBase & {
      kind: 'list';
      min_items: number;
      max_items: number;
      count: 'complete_rows' | 'first_row';
      fields: readonly Field[];
    })
  | (FieldBase & { kind: 'group'; fields: readonly Field[] })
  | (FieldBase & {
      kind: 'reference';
      target: { question_id: string; field_key: string };
      multiple: boolean;
    })
  | (FieldBase & { kind: 'fact' })
  | (FieldBase & { kind: 'asset'; accepts: 'image' | 'font' });

export interface Question {
  id: string;
  prompt: string;
  help: string | null;
  per_group: boolean;
  fields: readonly Field[];
}
export interface Section {
  id: string;
  title: string;
  questions: readonly Question[];
}
export type AnswerValue = Record<string, unknown>;

const schemas = new Map<string, z.ZodType<AnswerValue>>();

export function hasAnswerContent(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasAnswerContent);
  if (isObject(value))
    return Object.entries(value).some(([key, child]) => key !== 'id' && hasAnswerContent(child));
  return (
    typeof value === 'number' ||
    (typeof value === 'string' && value.replaceAll('\u0085', ' ').trim() !== '')
  );
}
export const rowId = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/);
const unique = (values: readonly unknown[]) => new Set(values).size === values.length;

function objectSchema(fields: readonly Field[]) {
  return z.strictObject(
    Object.fromEntries(fields.map((field) => [field.key, fieldSchema(field).optional()])),
  );
}

function fieldSchema(field: Field): z.ZodType {
  switch (field.kind) {
    case 'text': {
      const schema = z.string().max(field.max_length);
      return field.format === 'hex_colour' ? schema.regex(/^(?:|#[0-9A-Fa-f]{6})$/) : schema;
    }
    case 'choice':
      return z.enum(field.options.map((option) => option.value)).nullable();
    case 'multi_choice':
      return z.array(z.enum(field.options.map((option) => option.value))).refine(unique);
    case 'number': {
      let schema = z.number();
      if (field.integer) schema = schema.int();
      if (field.min !== null) schema = schema.min(field.min);
      if (field.max !== null) schema = schema.max(field.max);
      return schema.nullable();
    }
    case 'date':
      return z.iso.date().nullable();
    case 'text_list':
      return z.array(z.string().max(field.item_max_length)).max(field.max_items);
    case 'list':
      return z
        .array(objectSchema(field.fields).extend({ id: rowId }))
        .max(field.max_items)
        .refine((rows) => unique(rows.map((row) => row.id)));
    case 'group':
      return objectSchema(field.fields);
    case 'reference':
      return field.multiple ? z.array(rowId).refine(unique) : rowId.nullable();
    case 'fact':
      return uuid.nullable();
    case 'asset':
      return uuid.nullable();
  }
}

/** A strict object of the question's fields; every field is optional while editing. */
export function answerValueSchema(question: Question): z.ZodType<AnswerValue> {
  let schema = schemas.get(question.id);
  if (!schema) {
    schema = objectSchema(question.fields);
    schemas.set(question.id, schema);
  }
  return schema;
}

function isObject(value: unknown): value is AnswerValue {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rowComplete(fields: readonly Field[], row: AnswerValue): boolean {
  const required = fields.filter((field) => field.required);
  return required.length > 0
    ? required.every((field) => hasValue(field, row[field.key]))
    : fields.some((field) => hasValue(field, row[field.key]));
}

export function hasValue(field: Field, value: unknown): boolean {
  if (value === undefined || value === null) return false;
  switch (field.kind) {
    case 'text':
    case 'date':
      return typeof value === 'string' && value.trim() !== '';
    case 'choice':
    case 'number':
      return true;
    case 'reference':
      return !field.multiple || (Array.isArray(value) && value.length > 0);
    case 'multi_choice':
      return Array.isArray(value) && value.length > 0;
    case 'text_list':
      return (
        Array.isArray(value) &&
        value.filter((item: unknown) => typeof item === 'string' && item.trim() !== '').length >=
          Math.max(field.min_items, 1)
      );
    case 'list': {
      if (!Array.isArray(value)) return false;
      const complete = (row: unknown) => isObject(row) && rowComplete(field.fields, row);
      return field.count === 'first_row'
        ? complete(value[0])
        : value.filter(complete).length >= Math.max(field.min_items, 1);
    }
    case 'group':
      return (
        isObject(value) &&
        field.fields
          .filter((child) => child.required)
          .every((child) => hasValue(child, value[child.key]))
      );
    case 'fact':
      return typeof value === 'string';
    case 'asset':
      return typeof value === 'string';
  }
}

/** True when every required top-level field has a value. */
export function isComplete(question: Question, value: AnswerValue): boolean {
  return question.fields
    .filter((field) => field.required)
    .every((field) => hasValue(field, value[field.key]));
}

export function answerState(
  question: Question,
  value: AnswerValue,
  decideLater: boolean,
): 'empty' | 'answered' | 'decide_later' {
  return decideLater ? 'decide_later' : isComplete(question, value) ? 'answered' : 'empty';
}

/** Walk catalog fields, preserving the first appearance of each referenced fact. */
export function factReferences(question: Question, value: AnswerValue): string[] {
  const ids = new Set<string>();
  const walk = (fields: readonly Field[], object: AnswerValue) => {
    for (const field of fields) {
      const child = object[field.key];
      if (field.kind === 'fact' && typeof child === 'string') ids.add(child);
      if (field.kind === 'group' && isObject(child)) walk(field.fields, child);
      if (field.kind === 'list' && Array.isArray(child))
        for (const row of child) if (isObject(row)) walk(field.fields, row);
    }
  };
  walk(question.fields, value);
  return [...ids];
}

export interface AssetReference {
  file_id: string;
  accepts: 'image' | 'font';
}
/** Walk catalog fields, preserving the first appearance of each linked file. */
export function assetReferences(question: Question, value: AnswerValue): AssetReference[] {
  const links = new Map<string, AssetReference>();
  const walk = (fields: readonly Field[], object: AnswerValue) => {
    for (const field of fields) {
      const child = object[field.key];
      if (field.kind === 'asset' && typeof child === 'string' && !links.has(child))
        links.set(child, { file_id: child, accepts: field.accepts });
      if (field.kind === 'group' && isObject(child)) walk(field.fields, child);
      if (field.kind === 'list' && Array.isArray(child))
        for (const row of child) if (isObject(row)) walk(field.fields, row);
    }
  };
  walk(question.fields, value);
  return [...links.values()];
}

export function assetLinkError(
  link: AssetReference,
  file: { kind: SourceKind; archived: boolean } | undefined,
): string | undefined {
  if (!file) return 'Unknown file';
  if (file.archived) return 'File is archived';
  if (link.accepts === 'image' && file.kind !== 'photo') return 'Choose an image file';
  if (link.accepts === 'font' && file.kind !== 'font') return 'Choose a font file';
  return undefined;
}
