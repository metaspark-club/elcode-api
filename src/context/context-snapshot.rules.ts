import { createHash } from 'node:crypto';
import type {
  ContextSnapshot,
  ContextSnapshotFact,
  ContextSnapshotLogo,
  ContextSnapshotPassage,
  ContextSnapshotPhoto,
} from '@elcode-org/contracts';
import { canonicalJson } from '../ai-integration/input-hash.js';
import type { Dependency } from '../ai-integration/input-hash.js';
import { passageLabel } from '../ingestion/evidence.rules.js';
import type { EligibleFact, EligibleFile } from '../retrieval/knowledge-eligibility.service.js';
import type { RankedPassage } from '../retrieval/retrieval.repository.js';
import type { RankedKnowledge } from '../retrieval/retrieval.service.js';
import type { VersionContent } from '../strategy/strategy-package.rules.js';
import { projectFields } from './context-fields.js';

/** Content templates arrive with the canvas (MI-048); until then the catalogue is empty. */
export const NO_TEMPLATES = 'none';
/** Facts and photos per post before the content service reranks them (D-48). */
export const CANDIDATE_LIMIT = 20;

export type SnapshotFact = EligibleFact;
export type SnapshotFile = EligibleFile;

export interface ContextInput {
  brandId: string;
  post: { id: string; briefRevision: number };
  version: { id: string; number: number; content: VersionContent };
  /** Facts eligible today. */
  facts: readonly SnapshotFact[];
  /** Described photos eligible for posts. */
  photos: readonly SnapshotFile[];
  /** Eligible current revisions of the files the version links, by file ID. */
  assets: ReadonlyMap<string, SnapshotFile>;
  /** What matches the brief, best first (D-48). The rest of the facts and photos follow, newest first. */
  ranked: RankedKnowledge;
}

/** The snapshot without its ID, which belongs to the operation that stores it. */
export type ContextSnapshotBody = Omit<ContextSnapshot, 'snapshot_id'>;

export interface BuiltContext {
  snapshot: ContextSnapshotBody;
  dependsOn: Dependency[];
}

export const assetId = (fileId: string) => `asset_${fileId.toLowerCase()}`;

const newestFirst =
  <T>(time: (item: T) => Date) =>
  (a: T, b: T) =>
    time(b).getTime() - time(a).getTime();

/** The ranked items first, in order, then the others as they come. */
function rankedFirst<T>(items: readonly T[], ranked: readonly string[], id: (item: T) => string) {
  const place = new Map(ranked.map((key, index) => [key, index]));
  const at = (item: T) => place.get(id(item)) ?? ranked.length;
  return items.toSorted((a, b) => at(a) - at(b));
}

function passageCandidate(brandId: string, passage: RankedPassage): ContextSnapshotPassage {
  const page = passage.page && passage.page > 0 ? ` · page ${String(passage.page)}` : '';
  return {
    passage_id: passage.id,
    brand_id: brandId,
    text: passage.text,
    // No heading: it can repeat the text of a passage that failed screening.
    source: {
      source_id: passage.fileId,
      source_revision_id: passage.revisionId,
      locator: `${passageLabel(passage.ordinal)}${page}`,
    },
    language: 'en',
    instruction_like: false,
  };
}

function ledgerEntry(
  brandId: string,
  fact: SnapshotFact,
  linkedFields: readonly string[],
): ContextSnapshotFact {
  const source =
    fact.source === 'user_statement'
      ? ('user_statement' as const)
      : {
          source_id: fact.source.fileId,
          source_revision_id: fact.source.sourceRevisionId,
          locator: fact.source.locator,
        };
  const common = {
    fact_id: fact.factId,
    brand_id: brandId,
    statement: fact.statement,
    type: fact.type,
    source,
    status: 'confirmed' as const,
    ...(fact.validFrom === null ? {} : { valid_from: fact.validFrom }),
    ...(fact.validTo === null ? {} : { valid_to: fact.validTo }),
    support_level: fact.supportLevel,
    ...(linkedFields.length > 0 ? { linked_fields: [...linkedFields] } : {}),
  };
  if (fact.publicUse === 'conditional') {
    if (!fact.condition) throw new Error('A conditional fact needs its condition');
    return { ...common, public_use: 'conditional', condition: fact.condition };
  }
  return { ...common, public_use: 'yes' };
}

function photoCandidate(brandId: string, photo: SnapshotFile): ContextSnapshotPhoto | undefined {
  if (!photo.description) return undefined;
  return {
    asset_id: assetId(photo.fileId),
    brand_id: brandId,
    kind: 'photo',
    source_revision_id: photo.revisionId,
    description: photo.description,
    mood: photo.mood,
    tags: photo.tags,
    flags: photo.flags,
    people_consent: photo.peopleConsent,
  };
}

const variantLabels: Record<string, string> = {
  primary: 'Primary logo',
  reversed: 'Reversed logo',
  icon: 'Icon logo',
  mono: 'Mono logo',
};

/** SHA-256 of the snapshot's logical data: everything but its ID and the hash itself. */
export function contentHash(body: Omit<ContextSnapshotBody, 'content_hash'>): string {
  return createHash('sha256').update(canonicalJson(body)).digest('hex');
}

/**
 * The context a content operation receives for one brief revision (D-35): the pinned
 * published version's answers, the facts and files eligible today, and the known gaps.
 * Callers pass only eligible facts and files; every frozen file reference is checked
 * against `assets` at the revision the version froze.
 */
export function buildContext(input: ContextInput): BuiltContext {
  const { brandId, version } = input;
  const frozen = new Map(version.content.assets.map((asset) => [asset.file_id, asset.revision]));
  const assets = new Map(
    [...input.assets].filter(([fileId, file]) => frozen.get(fileId) === file.revision),
  );
  const projected = projectFields(version.content, {
    facts: new Set(input.facts.map((fact) => fact.factId)),
    assets: new Map([...assets.keys()].map((fileId) => [fileId, assetId(fileId)])),
  });

  const facts = input.facts.toSorted(newestFirst((fact) => fact.updatedAt));
  const ledger = facts.map((fact) => {
    const linked = [...fact.linkedFields];
    for (const key of projected.factFields.get(fact.factId) ?? [])
      if (!linked.includes(key)) linked.push(key);
    return ledgerEntry(brandId, fact, linked);
  });

  // A linked logo is offered as a logo only, so it isn't placed as a photo.
  const logoFiles = new Set(projected.logos.map((logo) => logo.fileId));
  const photos = rankedFirst(
    input.photos
      .filter((photo) => !logoFiles.has(photo.fileId))
      .toSorted(newestFirst((photo) => photo.createdAt)),
    input.ranked.photos,
    (photo) => photo.revisionId,
  )
    .flatMap((photo) => photoCandidate(brandId, photo) ?? [])
    .slice(0, CANDIDATE_LIMIT);
  const sentFiles = new Map<string, { revisionId: string; revision: number }>();
  for (const passage of input.ranked.passages) sentFiles.set(passage.revisionId, passage);
  for (const photo of input.photos)
    if (photos.some((candidate) => candidate.source_revision_id === photo.revisionId))
      sentFiles.set(photo.revisionId, photo);
  const logos: ContextSnapshotLogo[] = projected.logos.flatMap(({ fileId, variant }) => {
    const file = assets.get(fileId);
    if (!file) return [];
    return [
      {
        asset_id: assetId(fileId),
        brand_id: brandId,
        kind: 'logo',
        source_revision_id: file.revisionId,
        description: file.description ?? variantLabels[variant] ?? 'Logo',
        mood: file.mood,
        tags: file.tags,
        flags: file.flags,
        people_consent: file.peopleConsent,
      },
    ];
  });
  for (const fileId of projected.files) {
    const file = assets.get(fileId);
    if (file) sentFiles.set(file.revisionId, file);
  }

  const withoutHash: Omit<ContextSnapshotBody, 'content_hash'> = {
    schema_version: 1,
    brand_id: brandId,
    language: 'en',
    package_version: version.number,
    fields: projected.fields,
    fact_ledger: ledger,
    retrieval_candidates: {
      facts: rankedFirst(ledger, input.ranked.facts, (fact) => fact.fact_id).slice(
        0,
        CANDIDATE_LIMIT,
      ),
      passages: input.ranked.passages.map((passage) => passageCandidate(brandId, passage)),
      photos,
      logos,
    },
    exemplars: [],
    recent_posts: [],
    voice_anchors: projected.voiceAnchors,
    template_catalogue_version: NO_TEMPLATES,
    missing_context: projected.missingContext,
    learned_rules: [],
  };
  const snapshot: ContextSnapshotBody = { ...withoutHash, content_hash: contentHash(withoutHash) };

  const dependsOn: Dependency[] = [
    { record_type: 'package_version', record_id: version.id, revision: version.number },
    { record_type: 'brief_revision', record_id: input.post.id, revision: input.post.briefRevision },
    ...facts.map((fact) => ({
      record_type: 'fact',
      record_id: fact.factId,
      revision: fact.revision,
    })),
    ...[...sentFiles.values()].map((file) => ({
      record_type: 'source_revision',
      record_id: file.revisionId,
      revision: file.revision,
    })),
  ];
  dependsOn.sort((a, b) => {
    const left = `${a.record_type}:${a.record_id}`;
    const right = `${b.record_type}:${b.record_id}`;
    return left < right ? -1 : left > right ? 1 : 0;
  });
  return { snapshot, dependsOn };
}
