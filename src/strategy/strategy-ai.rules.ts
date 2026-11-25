import type {
  IngestionAnalyseAnswersInput,
  IngestionAnalyseAnswersOutput,
  IngestionSuggestAnswersInput,
  IngestionSuggestAnswersOutput,
  IngestionSuggestAnswersQuestion,
  ValidationIssue,
} from '@elcode-org/contracts';
import { usableText } from '../ingestion/ingestion.rules.js';
import { hasAnswerContent } from './question-fields.js';
import type { AnswerValue, Field, Question } from './question-fields.js';

export const analyseAnswers = 'ingestion.analyse_answers';
export const suggestAnswers = 'ingestion.suggest_answers';
export const SUGGESTION_BATCH_SIZE = 5;
export const SUGGESTION_EVIDENCE_LIMIT = 40;
export const ANSWER_ANALYSIS_DEBOUNCE_MS = 1_000;

// Three questions edit different children of the same context list. Use a distinct
// real child path for each so the AI can identify which question it answered.
const segmentFields = new Map([
  ['3.1', 's3.segments[].name'],
  ['3.2', 's3.segments[].jobs.functional'],
  ['3.3', 's3.segments[].objections'],
]);

export function contextFieldKey(question: Question, field: Field) {
  return (field.key === 's3.segments' && segmentFields.get(question.id)) || field.key;
}

export function suggestionQuestion(
  question: Question,
  field: Field,
): IngestionSuggestAnswersQuestion {
  return {
    field_key: contextFieldKey(question, field),
    question:
      question.fields.length === 1 ? question.prompt : `${question.prompt} — ${field.label}`,
    answer_type:
      field.kind === 'choice'
        ? 'choice'
        : field.kind === 'text' && !field.multiline
          ? 'short'
          : 'long',
    ...(field.kind === 'choice' ? { options: field.options.map(({ label }) => label) } : {}),
  };
}

export function isStrategyAiOperation(type: string) {
  return type === analyseAnswers || type === suggestAnswers;
}

function isRecord(value: unknown): value is AnswerValue {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function renderAnswerField(field: Field, value: unknown): string[] {
  if (field.kind === 'reference') return [];
  if (field.kind === 'group' || field.kind === 'list') {
    const rows = Array.isArray(value) ? value : [value];
    return rows.flatMap((row: unknown) =>
      isRecord(row)
        ? field.fields.flatMap((child) => renderAnswerField(child, row[child.key]))
        : [],
    );
  }
  const values = (Array.isArray(value) ? value : [value]).flatMap((item: unknown) => {
    if (typeof item === 'number') return [String(item)];
    if (typeof item !== 'string' || !usableText(item)) return [];
    if (field.kind === 'choice' || field.kind === 'multi_choice')
      return [field.options.find((option) => option.value === item)?.label ?? item];
    return [item];
  });
  return values.length > 0 ? [`${field.label}: ${values.join(', ')}`] : [];
}

export function answerForAnalysis(
  question: Question,
  id: string,
  value: AnswerValue,
): IngestionAnalyseAnswersInput['answers'][number] | undefined {
  const nonEmpty = question.fields.filter((field) => hasAnswerContent(value[field.key]));
  const [first] = nonEmpty;
  if (!first) return;
  const single = value[first.key];
  const answerText =
    nonEmpty.length === 1 && first.kind === 'text' && typeof single === 'string'
      ? single
      : nonEmpty.flatMap((field) => renderAnswerField(field, value[field.key])).join('\n');
  if (!usableText(answerText)) return;
  return {
    answer_id: id,
    field_key: contextFieldKey(question, first),
    question: question.prompt,
    answer_text: answerText,
  };
}

function issue(path: string, message: string): ValidationIssue {
  return { path, message, keyword: 'semantic' };
}

export function checkSuggestions(
  input: IngestionSuggestAnswersInput,
  output: IngestionSuggestAnswersOutput,
) {
  const requested = new Set(input.questions.map(({ field_key }) => field_key));
  const gaps = new Set(input.known_gaps);
  const cited = new Set(input.evidence.map(({ id }) => id));
  const unanswerable = new Set(output.unanswerable);
  for (const key of gaps)
    if (!unanswerable.has(key)) return issue('/unanswerable', 'must include every known gap');
  for (const key of unanswerable)
    if (!requested.has(key) && !gaps.has(key))
      return issue('/unanswerable', 'must identify a requested field or known gap');
  const seen = new Set<string>();
  for (const [index, suggestion] of output.suggestions.entries()) {
    const { field_key: key, supporting_ids: ids, answer, rationale } = suggestion;
    const path = `/suggestions/${String(index)}`;
    if (!requested.has(key) || unanswerable.has(key) || seen.has(key))
      return issue(`${path}/field_key`, 'must identify an answerable, unique requested field');
    if (ids.some((id) => !cited.has(id)))
      return issue(`${path}/supporting_ids`, 'must cite only evidence from the request');
    if (!usableText(answer) || !usableText(rationale))
      return issue(path, 'answer and rationale must contain usable text');
    seen.add(key);
  }
}

export function completeUnanswerable(
  input: IngestionSuggestAnswersInput,
  output: IngestionSuggestAnswersOutput,
) {
  const suggested = new Set(output.suggestions.map(({ field_key }) => field_key));
  const unanswerable = new Set(output.unanswerable);
  for (const { field_key } of input.questions) {
    if (!suggested.has(field_key)) unanswerable.add(field_key);
  }
  return { ...output, unanswerable: [...unanswerable] };
}

export function checkAnalysis(
  input: IngestionAnalyseAnswersInput,
  output: IngestionAnalyseAnswersOutput,
) {
  const answers = new Map(input.answers.map((answer) => [answer.answer_id, answer]));
  for (const kind of ['statements', 'claims'] as const) {
    for (const [index, { answer_id, quote, text }] of output[kind].entries()) {
      const path = `/${kind}/${String(index)}`;
      const answer = answers.get(answer_id);
      if (!answer) return issue(`${path}/answer_id`, 'must identify an answer from the request');
      if (!usableText(quote) || !answer.answer_text.includes(quote))
        return issue(`${path}/quote`, 'must be an exact substring of the identified answer');
      if (!usableText(text)) return issue(`${path}/text`, 'must contain usable text');
    }
  }
  for (const [index, gap] of output.gaps.entries()) {
    if (answers.get(gap.answer_id)?.field_key !== gap.field_key)
      return issue(`/gaps/${String(index)}`, 'must identify a matching answer and field');
    if (!usableText(gap.detail))
      return issue(`/gaps/${String(index)}/detail`, 'must contain usable text');
  }
}
