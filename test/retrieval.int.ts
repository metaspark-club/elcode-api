import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { INestApplication } from '@nestjs/common';
import { validate } from '@elcode-org/contracts';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { z } from 'zod';
import { createHttpApp } from '../src/bootstrap.js';
import { parseConfig } from '../src/config/config.js';
import { BrandsRepository } from '../src/db/brands.repository.js';
import { DATABASE } from '../src/db/db.js';
import type { Db } from '../src/db/db.js';
import { evidenceItems } from '../src/db/schema/ingestion.js';
import { sourceFiles } from '../src/db/schema/sources.js';
import { FactsRepository } from '../src/knowledge/facts.repository.js';
import { insertFact } from './fact-fixtures.js';
import { retrievalFixtures, vectorNear } from './retrieval-fixtures.js';

const preview = z.object({
  content_hash: z.string(),
  depends_on: z.array(
    z.object({ record_type: z.string(), record_id: z.string(), revision: z.number() }),
  ),
  snapshot: z.looseObject({
    fact_ledger: z.array(z.looseObject({ fact_id: z.string() })),
    retrieval_candidates: z.looseObject({
      facts: z.array(z.looseObject({ fact_id: z.string(), condition: z.string().optional() })),
      passages: z.array(
        z.looseObject({
          passage_id: z.string(),
          text: z.string(),
          source: z.looseObject({
            source_id: z.string(),
            source_revision_id: z.string(),
            locator: z.string(),
          }),
        }),
      ),
      photos: z.array(z.looseObject({ source_revision_id: z.string() })),
    }),
  }),
});

/** Shares the brief's words ("Kettlebell coaching"), so it ranks by words as well as by vector. */
const MATCH = 'Kettlebell coaching and kettlebell technique for parents';

describe('retrieval for posts (D-48)', () => {
  let app: INestApplication<Server>;
  let db: Db;
  let fixture: ReturnType<typeof retrievalFixtures>;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    app = await createHttpApp(parseConfig(process.env), { write: () => undefined });
    await app.init();
    db = app.get<Db>(DATABASE);
    fixture = retrievalFixtures(db);
  });
  afterAll(() => app.close());

  const brand = async () =>
    (
      await app
        .get(BrandsRepository)
        .create({ name: 'Retrieval', slug: `retrieval-${randomUUID()}` })
    ).id;

  const briefFor = (pillar: string, revision: number) => ({
    expected_revision: revision,
    package_version: 1,
    objective_id: 'o1',
    segment_id: 'a1',
    pillar_id: pillar,
    campaign_id: null,
    cta_id: null,
    customer_action: 'book',
    prices: [],
  });

  /** A post about pillar p1 at brief revision 2, whose query vector points along axis 0. */
  async function post(brandId: string, embedded = true) {
    await fixture.publish(brandId);
    const { id } = z
      .object({ id: z.uuid() })
      .parse(
        (
          await http()
            .post(`/brands/${brandId}/posts`)
            .send({ name: 'Post', package_version: 1 })
            .expect(201)
        ).body,
      );
    await http().put(`/brands/${brandId}/posts/${id}/brief`).send(briefFor('p1', 1)).expect(200);
    if (embedded) await fixture.embed(brandId, 'query', id, vectorNear(1), 2);
    return id;
  }

  async function context(brandId: string, postId: string) {
    const body = preview.parse(
      (await http().get(`/brands/${brandId}/posts/${postId}/context`).expect(200)).body,
    );
    expect(validate('context-snapshot', { ...body.snapshot, snapshot_id: randomUUID() })).toEqual({
      valid: true,
    });
    const { facts, passages, photos } = body.snapshot.retrieval_candidates;
    return {
      ...body,
      facts: facts.map((item) => item.fact_id),
      passages: passages.map((item) => item.passage_id),
      photos: photos.map((item) => item.source_revision_id),
    };
  }

  const fact = (brandId: string, change: Partial<Parameters<typeof insertFact>[1]> = {}) =>
    insertFact(db, {
      brandId,
      statement: MATCH,
      type: 'policy',
      status: 'confirmed',
      publicUse: 'yes',
      ...change,
    });

  // Every ineligible item is a perfect match by vector and by words; every eligible one is weak.
  describe('never returns an ineligible item, however well it matches', () => {
    const ids: Record<string, string> = {};
    const eligible: Record<'facts' | 'passages' | 'photos', string[]> = {
      facts: [],
      passages: [],
      photos: [],
    };
    let result: Awaited<ReturnType<typeof context>>;
    let sent: string;

    beforeAll(async () => {
      const brandId = await brand();
      const other = await brand();
      const postId = await post(brandId);

      const best = async (
        type: 'fact' | 'passage' | 'photo_description',
        id: string,
        revision = 1,
      ) => fixture.embed(brandId, type, id, vectorNear(1), revision);
      const badFact = async (name: string, change: Parameters<typeof fact>[1]) => {
        const row = await fact(brandId, change);
        await best('fact', row.id);
        ids[name] = row.id;
        return row;
      };
      const doc = (options = {}) => fixture.addFile(brandId, 'document', options);
      const from = (file: { revisionId: string }) => ({
        sourceLocator: { source_revision_id: file.revisionId },
      });

      const good = await fact(brandId, { statement: 'Free parking' });
      await fixture.embed(brandId, 'fact', good.id, vectorNear(0.2));
      const conditional = await fact(brandId, {
        statement: 'Towels included',
        publicUse: 'conditional',
        condition: 'Members only',
        validTo: '2099-12-31',
      });
      eligible.facts.push(good.id, conditional.id);

      await badFact('fact: unconfirmed', { status: 'unconfirmed' });
      await badFact('fact: retired', { status: 'retired' });
      await badFact('fact: internal', { publicUse: 'internal' });
      await badFact('fact: waiting for a re-check', { needsRecheck: true });
      await badFact('fact: not yet valid', { validFrom: '2099-01-01' });
      await badFact('fact: expired', { validTo: '2020-01-01' });
      await badFact('fact: price', { statement: `${MATCH} for €20` });
      const replacedDoc = await doc();
      await badFact('fact: source replaced', from(replacedDoc));
      await fixture.addRevision(brandId, replacedDoc.fileId, 'document', 2);
      await badFact('fact: source archived', from(await doc({ archived: true })));
      await badFact('fact: source not for posts', from(await doc({ decision: 'reference_only' })));

      const photo = async (options = {}) => fixture.addFile(brandId, 'photo', options);
      const goodPhoto = await photo();
      eligible.photos.push(await fixture.describe(goodPhoto, 'Reception desk'));
      await fixture.embed(brandId, 'photo_description', goodPhoto.revisionId, vectorNear(0.2));
      const badPhoto = async (name: string, options = {}, described = true) => {
        const file = await photo(options);
        if (described) await fixture.describe(file, MATCH);
        await best('photo_description', file.revisionId);
        ids[name] = file.revisionId;
        return file;
      };
      const replacedPhoto = await badPhoto('photo: replaced');
      await fixture.addRevision(brandId, replacedPhoto.fileId, 'photo', 2, { decision: null });
      await badPhoto('photo: archived', { archived: true });
      await badPhoto('photo: no decision', { decision: null });
      await badPhoto('photo: reference only', { decision: 'reference_only' });
      await badPhoto('photo: do not use', { decision: 'do_not_use' });
      await badPhoto('photo: consent missing', { peoplePresent: null, consent: 'no' });
      await badPhoto('photo: not described', {}, false);

      const goodDoc = await doc();
      const plain = await fixture.addPassage(goodDoc, 'Showers are on the ground floor.');
      const reviewed = await fixture.addPassage(goodDoc, 'Lockers are free.', { ordinal: 2 });
      const reviewedClaim = await fixture.addEvidence(
        goodDoc,
        { statement: 'Lockers are free' },
        2,
      );
      const reviewedFact = await fact(brandId, {
        statement: 'Lockers are free',
        evidenceId: reviewedClaim.id,
        ...from(goodDoc),
      });
      eligible.facts.push(reviewedFact.id);
      eligible.passages.push(plain.id, reviewed.id);
      for (const id of eligible.passages)
        await fixture.embed(brandId, 'passage', id, vectorNear(0.2));

      const badPassage = async (name: string, options = {}, change = {}, text = MATCH) => {
        const file = await doc(options);
        const row = await fixture.addPassage(file, text, change);
        await best('passage', row.id);
        ids[name] = row.id;
        return file;
      };
      await badPassage('passage: not screened', {}, { instructionLike: null });
      await badPassage('passage: instruction-like', {}, { instructionLike: true });
      await badPassage('passage: retired', {}, { retired: true });
      await badPassage('passage: processing cancelled', { cancelled: true });
      await badPassage('passage: processing not finished', { jobState: 'analysing' });
      await badPassage('passage: file archived', { archived: true });
      await badPassage('passage: file reference only', { decision: 'reference_only' });
      await badPassage('passage: file without a decision', { decision: null });
      await badPassage('passage: not English', {}, { language: 'fr' });
      await badPassage('passage: price', {}, {}, `${MATCH} for €20`);
      const replaced = await badPassage('passage: file replaced');
      await fixture.addRevision(brandId, replaced.fileId, 'document', 2);
      await fixture.addEvidence(await badPassage('passage: unreviewed claim'), {
        status: 'proposed',
      });
      await fixture.addEvidence(await badPassage('passage: rejected claim'), {
        status: 'rejected',
      });
      await fixture.addEvidence(await badPassage('passage: instruction-like claim'), {
        type: 'instruction_like',
      });
      const internalSource = await badPassage('passage: claim became an internal fact');
      const internalClaim = await fixture.addEvidence(internalSource);
      await fact(brandId, {
        publicUse: 'internal',
        evidenceId: internalClaim.id,
        // Only the evidence item ties this fact to the passage.
        sourceLocator: { source_revision_id: internalSource.revisionId, passage_label: 'P9' },
      });
      const correctedSource = await badPassage('passage: claim corrected in its fact');
      const correctedClaim = await fixture.addEvidence(correctedSource, {
        statement: 'We have 500 members',
      });
      const corrected = await fact(brandId, {
        statement: 'We have 800 members',
        evidenceId: correctedClaim.id,
        ...from(correctedSource),
      });
      // The fact itself is still usable; only the passage's old wording is withheld.
      eligible.facts.push(corrected.id);
      // A fact typed against the passage, with no evidence item behind it.
      await fact(brandId, {
        status: 'retired',
        sourceLocator: {
          source_revision_id: (await badPassage('passage: cited by an ineligible fact')).revisionId,
          passage_label: 'P1',
        },
      });

      const otherFact = await fact(other);
      const otherDoc = await fixture.addFile(other, 'document');
      const otherPassage = await fixture.addPassage(otherDoc, MATCH);
      const otherPhoto = await fixture.describe(await fixture.addFile(other, 'photo'), MATCH);
      ids["fact: another brand's"] = otherFact.id;
      ids["passage: another brand's"] = otherPassage.id;
      ids["photo: another brand's"] = otherPhoto;
      for (const [type, id] of [
        ['fact', otherFact.id],
        ['passage', otherPassage.id],
        ['photo_description', otherPhoto],
      ] as const) {
        await fixture.embed(other, type, id, vectorNear(1));
        // Even a vector filed under this brand doesn't make another brand's item appear.
        await best(type, id);
      }

      result = await context(brandId, postId);
      sent = JSON.stringify(result);
    });

    it.each([
      'fact: unconfirmed',
      'fact: retired',
      'fact: internal',
      'fact: waiting for a re-check',
      'fact: not yet valid',
      'fact: expired',
      'fact: price',
      'fact: source replaced',
      'fact: source archived',
      'fact: source not for posts',
      "fact: another brand's",
      'photo: replaced',
      'photo: archived',
      'photo: no decision',
      'photo: reference only',
      'photo: do not use',
      'photo: consent missing',
      'photo: not described',
      "photo: another brand's",
      'passage: not screened',
      'passage: instruction-like',
      'passage: retired',
      'passage: processing cancelled',
      'passage: processing not finished',
      'passage: file replaced',
      'passage: file archived',
      'passage: file reference only',
      'passage: file without a decision',
      'passage: not English',
      'passage: price',
      'passage: unreviewed claim',
      'passage: rejected claim',
      'passage: instruction-like claim',
      'passage: claim became an internal fact',
      'passage: claim corrected in its fact',
      'passage: cited by an ineligible fact',
      "passage: another brand's",
    ])('%s', (name) => {
      const id = ids[name];
      if (!id) throw new Error(`No item for ${name}`);
      expect(sent).not.toContain(id);
    });

    it('returns every eligible item, the conditional fact with its condition', () => {
      expect(result.facts.toSorted()).toEqual(eligible.facts.toSorted());
      expect(result.photos).toEqual(eligible.photos);
      expect(result.passages.toSorted()).toEqual(eligible.passages.toSorted());
      expect(result.snapshot.retrieval_candidates.facts).toContainEqual(
        expect.objectContaining({ public_use: 'conditional', condition: 'Members only' }),
      );
    });
  });

  it('drops a fact, its passage and its photo as soon as they are revoked, vectors still stored', async () => {
    const brandId = await brand();
    const postId = await post(brandId);
    const file = await fixture.addFile(brandId, 'document');
    const passage = await fixture.addPassage(file, MATCH);
    const claim = await fixture.addEvidence(file, { statement: MATCH });
    const sourced = await fact(brandId, {
      evidenceId: claim.id,
      sourceLocator: { source_revision_id: file.revisionId },
    });
    const photo = await fixture.addFile(brandId, 'photo');
    await fixture.describe(photo, MATCH);
    await fixture.embed(brandId, 'fact', sourced.id, vectorNear(1));
    await fixture.embed(brandId, 'passage', passage.id, vectorNear(1));
    await fixture.embed(brandId, 'photo_description', photo.revisionId, vectorNear(1));
    expect(await context(brandId, postId)).toMatchObject({
      facts: [sourced.id],
      passages: [passage.id],
      photos: [photo.revisionId],
    });

    const archive = (fileId: string, archived: boolean) =>
      db.update(sourceFiles).set({ archived }).where(eq(sourceFiles.id, fileId));
    await archive(file.fileId, true);
    await archive(photo.fileId, true);
    expect(await context(brandId, postId)).toMatchObject({ facts: [], passages: [], photos: [] });
    expect((await fixture.embeddingOf(brandId, 'passage', passage.id))?.embedding).toBeTruthy();

    await archive(file.fileId, false);
    const { statement, type, publicUse, condition, validFrom, validTo } = sourced;
    await app.get(FactsRepository).append(brandId, sourced.id, {
      expectedRevision: 1,
      status: 'retired',
      content: { statement, type, publicUse, condition, validFrom, validTo },
    });
    expect(await context(brandId, postId)).toMatchObject({ facts: [], passages: [] });

    await db
      .update(evidenceItems)
      .set({ status: 'rejected' })
      .where(eq(evidenceItems.id, claim.id));
    expect((await context(brandId, postId)).passages).toEqual([]);
  });

  it("orders by the brief, so another pillar's vector changes what comes first", async () => {
    const brandId = await brand();
    const postId = await post(brandId);
    const file = await fixture.addFile(brandId, 'document');
    const items = { facts: [] as string[], passages: [] as string[], photos: [] as string[] };
    // Neutral texts: only the vectors tell the two apart. Each points along its own axis.
    for (const axis of [0, 1]) {
      const text = ['North entrance', 'South entrance'][axis] ?? '';
      const row = await fact(brandId, { statement: text });
      const passage = await fixture.addPassage(file, text, { ordinal: axis + 1 });
      const photo = await fixture.addFile(brandId, 'photo');
      await fixture.describe(photo, text);
      await fixture.embed(brandId, 'fact', row.id, vectorNear(0.9, axis));
      await fixture.embed(brandId, 'passage', passage.id, vectorNear(0.9, axis));
      await fixture.embed(brandId, 'photo_description', photo.revisionId, vectorNear(0.9, axis));
      items.facts.push(row.id);
      items.passages.push(passage.id);
      items.photos.push(photo.revisionId);
    }
    const first = await context(brandId, postId);
    expect(first).toMatchObject(items);

    await http()
      .put(`/brands/${brandId}/posts/${postId}/brief`)
      .send(briefFor('p2', 2))
      .expect(200);
    await fixture.embed(brandId, 'query', postId, vectorNear(1, 1), 3);
    expect(await context(brandId, postId)).toMatchObject({
      facts: items.facts.toReversed(),
      passages: items.passages.toReversed(),
      photos: items.photos.toReversed(),
    });

    // A passage names its place in the file, and its file revision is pinned.
    expect(first.snapshot.retrieval_candidates.passages[0]).toMatchObject({
      text: 'North entrance',
      language: 'en',
      instruction_like: false,
      source: {
        source_id: file.fileId,
        source_revision_id: file.revisionId,
        locator: 'P1 · page 2',
      },
    });
    expect(first.depends_on).toContainEqual({
      record_type: 'source_revision',
      record_id: file.revisionId,
      revision: 1,
    });
  });

  it('keeps offering a reprocessed passage whose label an old, retired fact used', async () => {
    const brandId = await brand();
    const postId = await post(brandId);
    const file = await fixture.addFile(brandId, 'document');
    await fixture.addPassage(file, 'Old text', { runNumber: 1, retired: true });
    const oldClaim = await fixture.addEvidence(file, { runNumber: 1 });
    await fact(brandId, {
      status: 'retired',
      evidenceId: oldClaim.id,
      sourceLocator: { source_revision_id: file.revisionId, passage_label: 'P1' },
    });
    const passage = await fixture.addPassage(file, MATCH, { runNumber: 2 });
    expect((await context(brandId, postId)).passages).toEqual([passage.id]);
  });

  it('works without vectors: word matches first, then newest facts and photos', async () => {
    const brandId = await brand();
    const postId = await post(brandId, false);
    const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute));
    const match = await fact(brandId, { updatedAt: at(1) });
    const older = await fact(brandId, { statement: 'Free parking', updatedAt: at(2) });
    const newer = await fact(brandId, { statement: 'Open daily', updatedAt: at(3) });
    const file = await fixture.addFile(brandId, 'document');
    const passage = await fixture.addPassage(file, 'A kettlebell class.');
    await fixture.addPassage(file, 'Showers are downstairs.', { ordinal: 2 });
    const matching = await fixture.addFile(brandId, 'photo');
    await fixture.describe(matching, 'A kettlebell on the floor');
    const plain = await fixture.addFile(brandId, 'photo');
    await fixture.describe(plain, 'Reception desk');
    expect(await context(brandId, postId)).toMatchObject({
      facts: [match.id, newer.id, older.id],
      passages: [passage.id],
      photos: [matching.revisionId, plain.revisionId],
    });
  });

  it("ignores a vector of an earlier revision, another model or another brief's query", async () => {
    const brandId = await brand();
    const postId = await post(brandId);
    const current = await fact(brandId, {
      statement: 'Open daily',
      updatedAt: new Date(Date.UTC(2026, 0, 1)),
    });
    await fixture.embed(brandId, 'fact', current.id, vectorNear(0.1));
    const outdated = await fact(brandId, { statement: 'Free parking' });
    await fixture.embed(brandId, 'fact', outdated.id, vectorNear(1), 7);
    const foreign = await fact(brandId, { statement: 'Towels included' });
    await fixture.embed(brandId, 'fact', foreign.id, vectorNear(1), 1, 'another-model');
    expect((await context(brandId, postId)).facts[0]).toBe(current.id);

    // The query vector of an earlier brief revision no longer ranks anything.
    await fixture.embed(brandId, 'query', postId, vectorNear(1), 1);
    expect((await context(brandId, postId)).facts.at(-1)).toBe(current.id);
  });

  it('sends at most 20 facts, 20 photos and 10 passages, never short because of a priced passage', async () => {
    const brandId = await brand();
    const postId = await post(brandId);
    const file = await fixture.addFile(brandId, 'document');
    for (let i = 0; i < 45; i += 1) {
      const priced = i < 33;
      const passage = await fixture.addPassage(
        file,
        priced ? `${MATCH} ${String(i)} for €20` : `Plain text ${String(i)}`,
        { ordinal: i + 1 },
      );
      await fixture.embed(brandId, 'passage', passage.id, vectorNear(priced ? 1 : 0.1));
    }
    for (let i = 0; i < 22; i += 1) {
      await fact(brandId, { statement: `Fact ${String(i)}` });
      await fixture.describe(await fixture.addFile(brandId, 'photo'), `Photo ${String(i)}`);
    }
    const result = await context(brandId, postId);
    expect(result.snapshot.fact_ledger).toHaveLength(22);
    expect(result.facts).toHaveLength(20);
    expect(result.photos).toHaveLength(20);
    expect(result.passages).toHaveLength(10);
    expect(JSON.stringify(result.snapshot)).not.toContain('€20');
    expect((await context(brandId, postId)).content_hash).toBe(result.content_hash);
  });
});
