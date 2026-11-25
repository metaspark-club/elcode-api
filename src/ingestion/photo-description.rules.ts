import type {
  IngestionDescribePhotoInput,
  IngestionDescribePhotoOutput,
  ValidationIssue,
} from '@elcode-org/contracts';
import { z } from 'zod';
import type { PackageContent } from '../strategy/strategy-package.rules.js';
import { usableText } from './ingestion.rules.js';

const MAX_LIST_ITEMS = 20;
const MAX_LABEL_LENGTH = 200;
const MAX_TEXT_LENGTH = 4_000;
const MAX_USE_REASON_LENGTH = 1_000;

function issue(path: string, message: string): ValidationIssue {
  return { path, message, keyword: 'semantic' };
}

function boundedList(path: string, list: readonly unknown[]) {
  if (list.length > MAX_LIST_ITEMS)
    return issue(path, `must contain at most ${String(MAX_LIST_ITEMS)} items`);
}

function boundedText(path: string, text: string, maxLength: number) {
  if (text.length > maxLength || !usableText(text))
    return issue(path, `must contain usable text of at most ${String(maxLength)} characters`);
}

export function checkPhotoDescription(
  output: IngestionDescribePhotoOutput,
): ValidationIssue | undefined {
  const { count, faces_visible: facesVisible, minors_possible: minorsPossible } = output.people;
  if (
    !Number.isSafeInteger(count) ||
    count < 0 ||
    (count === 0 && (facesVisible || minorsPossible))
  )
    return issue(
      '/people',
      'must report a non-negative person count consistent with faces and minors',
    );

  const description = boundedText('/description', output.description, MAX_TEXT_LENGTH);
  if (description) return description;
  const optionalText = {
    '/setting': output.setting,
    '/text_in_image': output.text_in_image,
    '/brand_fit_notes': output.brand_fit_notes,
  };
  for (const [path, text] of Object.entries(optionalText)) {
    if (!text) continue;
    const invalid = boundedText(path, text, MAX_TEXT_LENGTH);
    if (invalid) return invalid;
  }

  const lists = {
    '/subjects': output.subjects,
    '/mood': output.mood,
    '/occasions': output.occasions,
    '/dominant_colours': output.dominant_colours,
    '/tags': output.tags,
    '/quality/issues': output.quality.issues,
    '/review_flags': output.review_flags,
  };
  for (const [path, list] of Object.entries(lists)) {
    const invalid = boundedList(path, list);
    if (invalid) return invalid;
    for (const [index, label] of list.entries()) {
      const invalidLabel = boundedText(`${path}/${String(index)}`, label, MAX_LABEL_LENGTH);
      if (invalidLabel) return invalidLabel;
    }
  }

  const uses = boundedList('/suggested_uses', output.suggested_uses);
  if (uses) return uses;
  for (const [index, { pillar, reason }] of output.suggested_uses.entries()) {
    const path = `/suggested_uses/${String(index)}`;
    const invalid =
      boundedText(`${path}/pillar`, pillar, MAX_LABEL_LENGTH) ??
      boundedText(`${path}/reason`, reason, MAX_USE_REASON_LENGTH);
    if (invalid) return invalid;
  }
}

const vocabulary = z.string().trim().max(MAX_LABEL_LENGTH).refine(usableText);
const pillar = z.object({ name: vocabulary });

export function photoVocabulary(
  content?: Pick<PackageContent, 'sections'>,
): Pick<IngestionDescribePhotoInput, 'mood_words' | 'pillar_names'> {
  const questions = content?.sections.flatMap(({ questions }) => questions) ?? [];
  const mood = questions.find(({ question_id }) => question_id === '6.1');
  const pillars = questions.find(({ question_id }) => question_id === '7.1');
  const words: unknown = mood?.state === 'answered' ? mood.value['s6.mood.words'] : undefined;
  const rows: unknown = pillars?.state === 'answered' ? pillars.value['s7.pillars'] : undefined;
  const moodWords = Array.isArray(words)
    ? words.flatMap((word: unknown) => {
        const parsed = vocabulary.safeParse(word);
        return parsed.success ? [parsed.data] : [];
      })
    : [];
  const pillarNames = Array.isArray(rows)
    ? rows.flatMap((row: unknown) => {
        const parsed = pillar.safeParse(row);
        return parsed.success ? [parsed.data.name] : [];
      })
    : [];
  return {
    ...(moodWords.length > 0 && { mood_words: moodWords }),
    ...(pillarNames.length > 0 && { pillar_names: pillarNames }),
  };
}
