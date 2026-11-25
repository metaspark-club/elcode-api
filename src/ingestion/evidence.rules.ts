import type {
  IngestionClassifySourceOutput,
  IngestionExtractEvidenceItem,
  IngestionLabelledPassage,
  IngestionScreenPassagesOutput,
  ValidationIssue,
} from '@elcode-org/contracts';
import { z } from 'zod';
import { factTypes, validateFactDates } from '../knowledge/facts.rules.js';
import { containsPrice } from '../knowledge/price-text.js';
import { usableText } from './ingestion.rules.js';
import type { ProcessingOutcome } from './ingestion.rules.js';

export const evidenceTypes = [...factTypes, 'quotation', 'slogan', 'instruction_like'] as const;
const calendarDate = z.iso.date().regex(/^(?!0000)/);

export function passageLabel(ordinal: number) {
  return `P${String(ordinal)}`;
}

export function checkScreening(
  passages: IngestionLabelledPassage[],
  { results }: IngestionScreenPassagesOutput,
): ValidationIssue | undefined {
  const remaining = new Set(passages.map(({ label }) => label));
  for (const [index, { passage }] of results.entries()) {
    if (!remaining.delete(passage))
      return {
        path: `/results/${String(index)}/passage`,
        message: 'must identify a unique passage from the request',
        keyword: 'semantic',
      };
  }
  if (remaining.size > 0)
    return {
      path: '/results',
      message: 'must include a screening result for each passage',
      keyword: 'semantic',
    };
}

export function classifiedState({
  readable,
  language_supported,
}: IngestionClassifySourceOutput): ProcessingOutcome {
  if (!readable)
    return {
      state: 'needs_replacement_text',
      errorReason: 'The document could not be read. Paste its text to continue.',
    };
  if (!language_supported)
    return {
      state: 'needs_english_text',
      errorReason: 'The document is not in English. Paste English text to continue.',
    };
  return { state: 'analysing', errorReason: null };
}

// Match Python's whitespace splitting, including its four additional separator characters.
const pythonWhitespace = new RegExp(
  `[\\p{White_Space}${String.fromCharCode(0x1c)}-${String.fromCharCode(0x1f)}]+`,
  'gu',
);
export function normalizeQuote(value: string) {
  return value.replace(pythonWhitespace, ' ').replace(/^ | $/g, '');
}

export function evidenceIssue(
  item: IngestionExtractEvidenceItem,
  passage: { text: string; instructionLike: boolean | null } | undefined,
) {
  if (!passage) return 'missing_passage';
  if (passage.instructionLike !== false) return 'unscreened_or_flagged_passage';
  const { quote, text, condition, valid_from: from, valid_to: to } = item;
  if (
    !usableText(text) ||
    !usableText(quote) ||
    (condition !== undefined && !usableText(condition))
  )
    return 'invalid_text';
  const normalized = normalizeQuote(quote);
  if (!normalized || !normalizeQuote(passage.text).includes(normalized)) return 'quote_mismatch';
  if (normalized.split(' ').length > 25) return 'quote_too_long';
  if (containsPrice(quote, text, condition)) return 'price';
  if (
    (from !== undefined && !calendarDate.safeParse(from).success) ||
    (to !== undefined && !calendarDate.safeParse(to).success) ||
    validateFactDates(from ?? null, to ?? null)
  )
    return 'invalid_date';
}
