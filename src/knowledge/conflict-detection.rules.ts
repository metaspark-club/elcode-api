import type {
  IngestionDetectConflictsInput,
  IngestionDetectConflictsOutput,
  ValidationIssue,
} from '@elcode-org/contracts';
import type { Dependency } from '../ai-integration/input-hash.js';
import { containsPrice } from './price-text.js';
import type { factTypes } from './facts.rules.js';

export const detectConflicts = 'ingestion.detect_conflicts';
export const maxConflictStatements = 8;
const maxClusters = 10;
const subjectSimilarityThreshold = 0.5;
const subjectStopWords = new Set([
  'a',
  'an',
  'and',
  'are',
  'as',
  'at',
  'be',
  'by',
  'for',
  'from',
  'has',
  'have',
  'in',
  'is',
  'it',
  'of',
  'on',
  'or',
  'our',
  'that',
  'the',
  'their',
  'this',
  'to',
  'was',
  'we',
  'were',
  'will',
  'with',
  'you',
  'your',
]);

export interface ConflictStatement {
  id: string;
  kind: 'fact' | 'evidence';
  text: string;
  source: string;
  date: string | null;
}

export interface ConflictCandidate extends Omit<ConflictStatement, 'kind'> {
  type: (typeof factTypes)[number];
  fields: string[];
  priceContext: (string | null)[];
  pin: Dependency;
  sourcePin?: Dependency;
}

function subjectTokens(text: string) {
  // Times (including AM/PM) and numbers carry values, so they contribute no subject tokens.
  const words = text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\p{Nd}{1,2}:\p{Nd}{2}(?::\p{Nd}{2})?(?:\s*[ap]\.?m\b\.?)?/gu, ' ')
    .replace(/\p{Nd}{1,2}\s*[ap]\.?m\b\.?/gu, ' ')
    .match(/\p{L}+/gu);
  return new Set(words?.filter((word) => !subjectStopWords.has(word)));
}

function* subjectPairs(candidates: ConflictCandidate[]) {
  const groups = new Map<
    ConflictCandidate['type'],
    { candidate: ConflictCandidate; tokens: Set<string> }[]
  >();
  for (const candidate of candidates) {
    const tokens = subjectTokens(candidate.text);
    if (tokens.size === 0) continue;
    const group = groups.get(candidate.type);
    if (group) group.push({ candidate, tokens });
    else groups.set(candidate.type, [{ candidate, tokens }]);
  }
  for (const group of groups.values()) {
    for (const [index, { candidate: first, tokens: firstTokens }] of group.entries()) {
      for (let next = index + 1; next < group.length; next++) {
        const second = group[next];
        if (!second) continue;
        if (first.sourcePin && first.sourcePin.record_id === second.candidate.sourcePin?.record_id)
          continue;
        // Exact-field windows already handle candidates that share a field.
        if (first.fields.some((field) => second.candidate.fields.includes(field))) continue;
        let shared = 0;
        for (const token of firstTokens) {
          if (second.tokens.has(token)) shared++;
        }
        const union = firstTokens.size + second.tokens.size - shared;
        if (shared / union >= subjectSimilarityThreshold) yield [first, second.candidate];
      }
    }
  }
}

function* conflictWindows(candidates: ConflictCandidate[]) {
  const groups = new Map<string, ConflictCandidate[]>();
  for (const candidate of candidates) {
    for (const field of new Set(candidate.fields)) {
      const key = `${candidate.type}:${field}`;
      const group = groups.get(key);
      if (group) group.push(candidate);
      else groups.set(key, [candidate]);
    }
  }
  const seen = new Set<string>();
  for (const key of [...groups.keys()].sort()) {
    const group = groups.get(key) ?? [];
    // Consecutive windows share one statement, including the final short window.
    for (let start = 0; start + 1 < group.length; start += maxConflictStatements - 1) {
      const members = group.slice(start, start + maxConflictStatements);
      const memberKey = members.map(({ id }) => id).join(',');
      if (seen.has(memberKey)) continue;
      seen.add(memberKey);
      yield members;
    }
  }
  yield* subjectPairs(candidates);
}

function readConflictPage(candidates: ConflictCandidate[], offset: number) {
  const page: ConflictCandidate[][] = [];
  let index = 0;
  for (const window of conflictWindows(candidates)) {
    if (index++ < offset) continue;
    // Read one extra window to determine whether the next page exists.
    page.push(window);
    if (page.length > maxClusters) break;
  }
  return page;
}

export function clusterStatements(candidates: ConflictCandidate[], offset = 0) {
  const ordered = candidates
    .filter((candidate) => !containsPrice(candidate.text, ...candidate.priceContext))
    .toSorted((a, b) => a.id.localeCompare(b.id));
  let start = offset;
  let page = readConflictPage(ordered, start);
  if (start > 0 && page.length === 0) {
    start = 0;
    page = readConflictPage(ordered, start);
  }
  const clusters: {
    cluster_id: string;
    statements: Pick<ConflictStatement, 'id' | 'text' | 'source' | 'date'>[];
  }[] = [];
  const pins = new Map<string, Dependency>();
  for (const members of page.slice(0, maxClusters)) {
    clusters.push({
      cluster_id: `cluster-${String(clusters.length + 1)}`,
      statements: members.map(({ id, text, source, date }) => ({ id, text, source, date })),
    });
    for (const { pin, sourcePin } of members) {
      pins.set(pin.record_id, pin);
      if (sourcePin) pins.set(sourcePin.record_id, sourcePin);
    }
  }
  // Source locks must precede checks on evidence that a source edit can replace.
  const dependsOn = [...pins.values()].sort(
    (a, b) =>
      Number(b.record_type === 'source_revision') - Number(a.record_type === 'source_revision') ||
      a.record_id.localeCompare(b.record_id),
  );
  return {
    input: { clusters },
    dependsOn,
    nextOffset: page.length > maxClusters ? start + maxClusters : 0,
  };
}

export function checkConflictResults(
  input: IngestionDetectConflictsInput,
  output: IngestionDetectConflictsOutput,
): ValidationIssue | undefined {
  const clusters = new Map(
    input.clusters.map(({ cluster_id, statements }) => [
      cluster_id,
      new Set(statements.map(({ id }) => id)),
    ]),
  );
  for (const [index, result] of output.results.entries()) {
    const path = `/results/${String(index)}`;
    const members = clusters.get(result.cluster_id);
    if (!members)
      return {
        path: `${path}/cluster_id`,
        message: 'must identify a unique cluster from the request',
        keyword: 'semantic',
      };
    clusters.delete(result.cluster_id);
    const consistent = new Set(result.consistent);
    if (
      consistent.size !== result.consistent.length ||
      result.consistent.some((id) => !members.has(id))
    )
      return {
        path: `${path}/consistent`,
        message: 'must contain unique statement IDs from the cluster',
        keyword: 'semantic',
      };
    for (const [conflictIndex, { ids }] of result.conflicts.entries()) {
      const unique = new Set(ids);
      if (
        unique.size < 2 ||
        unique.size !== ids.length ||
        ids.some((id) => !members.has(id) || consistent.has(id))
      )
        return {
          path: `${path}/conflicts/${String(conflictIndex)}/ids`,
          message:
            'must contain at least two distinct statement IDs from the cluster, excluding consistent statements',
          keyword: 'semantic',
        };
    }
  }
}
