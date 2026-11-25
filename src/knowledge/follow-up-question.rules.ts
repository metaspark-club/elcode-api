import type {
  IngestionGenerateQuestionsGap,
  IngestionGenerateQuestionsInput,
  IngestionGenerateQuestionsOutput,
  IngestionGenerateQuestionsQuestion,
  ValidationIssue,
} from '@elcode-org/contracts';
import { usableText } from '../ingestion/ingestion.rules.js';
import { strategyQuestions, strategySections } from '../strategy/question-catalog.js';
import { hasAnswerContent } from '../strategy/question-fields.js';
import type { CurrentAnswer, PackageContent } from '../strategy/strategy-package.rules.js';

export const generateQuestions = 'ingestion.generate_questions';
export const MAX_OPEN_QUESTIONS = 3;

type Gap = { fieldKey: string; questionId: string; prompt: string };

export function strategyGaps(
  answers: ReadonlyMap<string, CurrentAnswer>,
  history: readonly { questionId: string; fieldKeys: readonly string[]; status: string }[],
  requestedFields?: ReadonlySet<string>,
): Gap[] {
  const openQuestions = new Set(
    history.filter(({ status }) => status === 'open').map(({ questionId }) => questionId),
  );
  const asked = new Map<string, Set<string>>();
  for (const { questionId, fieldKeys } of history) {
    const fields = asked.get(questionId) ?? new Set<string>();
    for (const key of fieldKeys) fields.add(key);
    asked.set(questionId, fields);
  }
  const gaps = new Map<string, Gap>();
  for (const question of strategyQuestions) {
    const answer = answers.get(question.id);
    if (
      !answer ||
      (!requestedFields && answer.state !== 'empty' && answer.state !== 'decide_later')
    )
      continue;
    if (openQuestions.has(question.id)) continue;
    const editable = question.fields.filter(({ kind }) => kind !== 'asset' && kind !== 'fact');
    const required = editable.filter(({ required }) => required);
    for (const { key } of required.length ? required : editable) {
      if (
        !gaps.has(key) &&
        (!requestedFields || requestedFields.has(key)) &&
        !asked.get(question.id)?.has(key) &&
        !hasAnswerContent(answer.value[key])
      )
        gaps.set(key, { fieldKey: key, questionId: question.id, prompt: question.prompt });
    }
  }
  return [...gaps.values()].slice(0, 10);
}

export function brandSummary(
  brandName: string,
  draft: ReadonlyMap<string, CurrentAnswer>,
  published?: Pick<PackageContent, 'sections'>,
): string {
  const basics = strategySections.find(({ id }) => id === 'basics');
  const saved = published?.sections.find(({ section_id }) => section_id === 'basics');
  const lines = (basics?.questions ?? []).flatMap((question) => {
    const answer = published
      ? saved?.questions.find(({ question_id }) => question_id === question.id)
      : draft.get(question.id);
    if (!answer || answer.state === 'decide_later') return [];
    return question.fields.flatMap(({ key, label }) => {
      const value = answer.value[key];
      if (!hasAnswerContent(value)) return [];
      return [`${label}: ${typeof value === 'string' ? value.trim() : JSON.stringify(value)}`];
    });
  });
  return Array.from([brandName, ...lines].join('\n'))
    .slice(0, 2000)
    .join('');
}

export function questionTextKey(text: string) {
  return text.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
}

export function wireGap({ fieldKey, prompt }: Gap, index: number): IngestionGenerateQuestionsGap {
  return { rank: index + 1, field_key: fieldKey, why_it_matters: prompt };
}

export function checkFollowUpOutput(
  input: IngestionGenerateQuestionsInput,
  output: IngestionGenerateQuestionsOutput,
): ValidationIssue | undefined {
  const requested = new Set(input.gaps.map(({ field_key }) => field_key));
  const texts = new Set((input.already_asked ?? []).map(questionTextKey));
  const fields = new Set<string>();
  for (const [index, question] of output.questions.entries()) {
    const path = `/questions/${String(index)}`;
    const key = questionTextKey(question.text);
    const validTarget = strategyQuestions.some(({ fields }) =>
      question.field_keys.every((key) => fields.some((field) => field.key === key)),
    );
    if (!validTarget || question.field_keys.some((key) => !requested.has(key)))
      return {
        path,
        message: 'fields must identify one strategy question in the request',
        keyword: 'semantic',
      };
    if (!usableText(question.text) || texts.has(key))
      return { path, message: 'question text must be usable and unique', keyword: 'semantic' };
    texts.add(key);
    for (const key of question.field_keys) {
      if (fields.has(key))
        return { path, message: 'fields must not be repeated', keyword: 'semantic' };
      fields.add(key);
    }
  }
}

export function selectFollowUps(
  output: IngestionGenerateQuestionsOutput,
  gaps: readonly Gap[],
  history: readonly { text: string; questionId: string; status: string }[],
) {
  const asked = new Set(history.map(({ text }) => questionTextKey(text)));
  const open = history.filter(({ status }) => status === 'open');
  const targets = new Set(open.map(({ questionId }) => questionId));
  const available = MAX_OPEN_QUESTIONS - open.length;
  const selected: { questionId: string; question: IngestionGenerateQuestionsQuestion }[] = [];
  for (const question of output.questions) {
    if (selected.length >= available) break;
    const questionId = gaps.find(({ fieldKey }) => fieldKey === question.field_keys[0])?.questionId;
    const key = questionTextKey(question.text);
    if (!questionId || targets.has(questionId) || asked.has(key)) continue;
    if (
      !question.field_keys.every((key) =>
        gaps.some(({ fieldKey, questionId: target }) => fieldKey === key && target === questionId),
      )
    )
      continue;
    selected.push({ questionId, question });
    targets.add(questionId);
    asked.add(key);
  }
  return selected;
}
