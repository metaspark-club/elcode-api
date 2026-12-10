import { randomUUID } from 'node:crypto';
import { freshnessChecker } from './operation-handlers.js';
import type { FreshnessChecker } from '../src/ai-integration/freshness-checker.js';
import type { Server } from 'node:http';
import type { INestApplication } from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';
import type { Express } from 'express';
import request from 'supertest';
import { z } from 'zod';
import type { Json } from '../src/ai-integration/input-hash.js';
import { createHttpApp } from '../src/bootstrap.js';
import { parseConfig } from '../src/config/config.js';
import { briefReferences } from '../src/content/brief.rules.js';
import { withSnapshotId } from '../src/content/caption.rules.js';
import { ContextBuilder } from '../src/context/context-builder.service.js';
import { ContextRepository } from '../src/context/context.repository.js';
import { BrandsRepository } from '../src/db/brands.repository.js';
import { DATABASE } from '../src/db/db.js';
import type { Db } from '../src/db/db.js';
import {
  aiOperationDiagnostics,
  aiOperations,
  aiProposals,
  inputSnapshots,
} from '../src/db/schema/ai-integration.js';
import { CaptionsRepository } from '../src/content/captions.repository.js';
import {
  postCaptionRevisions,
  postCaptionRewrites,
  postCaptionRuns,
} from '../src/db/schema/captions.js';
import { postBriefRevisions, posts } from '../src/db/schema/posts.js';
import { strategyPackageVersions } from '../src/db/schema/strategy.js';
import { IngestionRepository } from '../src/ingestion/ingestion.repository.js';
import { ConflictsRepository } from '../src/knowledge/conflicts.repository.js';
import { buildContentOutput } from '../src/mock-ai/content.js';
import type { PackageContent } from '../src/strategy/strategy-package.rules.js';
import { insertFact } from './fact-fixtures.js';
import { captureContractResponses } from './openapi-http.js';

const captions = z.object({
  post_state: z.string(),
  generation: z
    .object({
      operation_id: z.uuid(),
      state: z.string(),
      failure: z.string().nullable(),
      result: z
        .object({
          candidates: z.array(z.object({ id: z.string(), caption: z.string() })),
          needs_input: z.array(z.string()),
        })
        .nullable(),
    })
    .nullable(),
  caption: z
    .object({
      revision: z.number(),
      text: z.string(),
      approved: z.boolean(),
      fact_ids: z.array(z.string()),
    })
    .nullable(),
  rewrite: z
    .object({
      id: z.uuid(),
      operation_id: z.uuid(),
      state: z.string(),
      caption_revision: z.number(),
      failure: z.string().nullable(),
      result: z
        .object({
          options: z.array(z.object({ text: z.string(), facts: z.array(z.string()) })),
          needs_input: z.array(z.string()),
        })
        .nullable(),
    })
    .nullable(),
});
type Captions = z.infer<typeof captions>;
const error = z.object({ error: z.object({ code: z.string(), message: z.string() }) });

/** A version whose pillar p1 is for audience a1 only and pillar p2 for any audience. */
function packageContent(): PackageContent {
  const rows: Record<string, object[]> = {
    's4.objectives': [{ id: 'o1', name: 'Trials' }],
    's3.segments': [
      { id: 'a1', name: 'Parents' },
      { id: 'a2', name: 'Students' },
    ],
    's7.pillars': [
      { id: 'p1', name: 'Family tips', audiences: ['a1'] },
      { id: 'p2', name: 'Open days' },
    ],
    's7.campaigns': [],
    's4.ctas': [{ id: 'cta1', name: 'Book', wording: 'Book a trial' }],
  };
  return {
    schema_version: 3,
    gaps: [],
    facts: [],
    assets: [],
    sections: [
      {
        section_id: 's3',
        review: null,
        questions: Object.values(briefReferences).map(({ questionId, fieldKey }) => ({
          question_id: questionId,
          revision: 1,
          state: 'answered' as const,
          value: { [fieldKey]: rows[fieldKey] ?? [] },
        })),
      },
    ],
  };
}

describe('captions: rewrites, kept facts, refusals and cancel', () => {
  let app: INestApplication<Server>;
  let db: Db;
  let brands: BrandsRepository;
  let freshness: FreshnessChecker;
  let validateResponses: () => void;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    app = await createHttpApp(parseConfig(process.env), { write: () => undefined });
    validateResponses = captureContractResponses(app.getHttpAdapter().getInstance() as Express);
    await app.init();
    db = app.get<Db>(DATABASE);
    brands = app.get(BrandsRepository);
    freshness = freshnessChecker(
      brands,
      new IngestionRepository(db),
      new ConflictsRepository(db),
      new ContextRepository(db),
    );
  });
  afterAll(async () => {
    await app.close();
    validateResponses();
  });

  async function setup(change: Record<string, unknown> = {}) {
    const brand = await brands.create({ name: 'Captions brand', slug: `captions-${randomUUID()}` });
    await db
      .insert(strategyPackageVersions)
      .values({ brandId: brand.id, number: 1, content: packageContent() });
    const fact = await insertFact(db, {
      brandId: brand.id,
      statement: 'Our coaches hold national certificates.',
      type: 'credential',
      status: 'confirmed',
      publicUse: 'yes',
    });
    const created = z
      .object({ id: z.uuid() })
      .parse(
        (
          await http()
            .post(`/brands/${brand.id}/posts`)
            .send({ name: 'Trial week', package_version: 1 })
            .expect(201)
        ).body,
      );
    await http()
      .put(`/brands/${brand.id}/posts/${created.id}/brief`)
      .send({
        expected_revision: 1,
        package_version: 1,
        objective_id: 'o1',
        segment_id: 'a1',
        pillar_id: 'p1',
        campaign_id: null,
        cta_id: 'cta1',
        customer_action: 'book',
        prices: [],
        ...change,
      })
      .expect(200);
    const base = `/brands/${brand.id}/posts/${created.id}`;
    return { brandId: brand.id, postId: created.id, base, factId: fact.id };
  }

  const read = async (base: string): Promise<Captions> =>
    captions.parse((await http().get(`${base}/captions`).expect(200)).body);

  /** Finishes an operation as the worker would, with the mock's output for its stored input. */
  async function succeed(
    brandId: string,
    operationId: string,
    state: 'available' | 'stale' = 'available',
  ) {
    const [operation] = await db
      .select()
      .from(aiOperations)
      .where(eq(aiOperations.id, operationId));
    if (!operation) throw new Error('Missing operation');
    const [snapshot] = await db
      .select()
      .from(inputSnapshots)
      .where(eq(inputSnapshots.id, operation.snapshotId));
    const input = withSnapshotId(snapshot?.input, operation.snapshotId);
    const output = buildContentOutput(
      operation.type as 'content.generate_captions' | 'content.rewrite_caption_field',
      input,
    );
    await db.insert(aiProposals).values({
      brandId,
      operationId,
      output: output as Json,
      state,
      provenance: { promptVersion: null, modelVersion: null, pipelineVersion: 'test' },
    });
    await db
      .update(aiOperations)
      .set({ state: 'succeeded', finishedAt: new Date() })
      .where(eq(aiOperations.id, operationId));
    return { input: input as Record<string, unknown>, dependsOn: snapshot?.dependsOn ?? [] };
  }

  /** Waits until some session is blocked by the session `holder`. */
  async function someoneWaitsFor(holder: number) {
    for (let tries = 0; tries < 100; tries += 1) {
      const result = await db.execute<{ waiting: number }>(
        sql`select count(*)::int as waiting from pg_stat_activity
            where ${holder} = any(pg_blocking_pids(pid))`,
      );
      if ((result.rows[0]?.waiting ?? 0) > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('Nothing waited for the lock');
  }

  /**
   * Holds the post's row lock, starts approval, lets `meanwhile` run while approval waits, then
   * releases the lock and returns approval's response.
   */
  async function approveWhile(
    brandId: string,
    postId: string,
    base: string,
    meanwhile: (tx: Parameters<Parameters<Db['transaction']>[0]>[0]) => Promise<void>,
  ) {
    let approval: Promise<request.Response> | undefined;
    await db.transaction(async (tx) => {
      await tx
        .select({ id: posts.id })
        .from(posts)
        .where(and(eq(posts.brandId, brandId), eq(posts.id, postId)))
        .for('update');
      const holder = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
      approval = http()
        .post(`${base}/caption/approve`)
        .send({ expected_revision: 1 })
        .then((response) => response);
      await someoneWaitsFor(holder.rows[0]?.pid ?? 0);
      await meanwhile(tx);
    });
    if (!approval) throw new Error('Approval was not started');
    return approval;
  }

  async function proposalState(operationId: string) {
    const [proposal] = await db
      .select({ state: aiProposals.state })
      .from(aiProposals)
      .where(eq(aiProposals.operationId, operationId));
    return proposal?.state;
  }

  async function generated(base: string, brandId: string) {
    const started = captions.parse(
      (await http().post(`${base}/captions`).send({ expected_brief_revision: 2 }).expect(202)).body,
    );
    const operationId = started.generation?.operation_id ?? '';
    await succeed(brandId, operationId);
    const candidates = (await read(base)).generation?.result?.candidates ?? [];
    expect(candidates.length).toBeGreaterThan(0);
    return { operationId, candidate: candidates[0] ?? { id: '', caption: '' } };
  }

  it('refuses captions for an audience the pillar is not for', async () => {
    const { base } = await setup({ segment_id: 'a2' });
    const refused = await http().post(`${base}/captions`).send({ expected_brief_revision: 2 });
    expect(refused.status).toBe(400);
    expect(error.parse(refused.body).error.code).toBe('AUDIENCE_NOT_IN_PILLAR');

    const open = await setup({ segment_id: 'a2', pillar_id: 'p2' });
    await http().post(`${open.base}/captions`).send({ expected_brief_revision: 2 }).expect(202);
  });

  it("keeps a candidate's facts, rewrites a field and applies an option", async () => {
    const { brandId, postId, base, factId } = await setup();
    const { operationId, candidate } = await generated(base, brandId);

    const saved = captions.parse(
      (
        await http()
          .put(`${base}/caption`)
          .send({
            expected_revision: 0,
            text: `Start strong. ${candidate.caption}`,
            candidate: { operation_id: operationId, candidate_id: candidate.id },
          })
          .expect(200)
      ).body,
    );
    expect(saved.caption?.fact_ids).toEqual([factId]);
    expect(await proposalState(operationId)).toBe('applied');
    await http().post(`${base}/caption/approve`).send({ expected_revision: 1 }).expect(200);

    const rewrite = (body: Record<string, unknown>) =>
      http()
        .post(`${base}/caption/rewrites`)
        .send({ field_role: 'hook', comment: 'Make it warmer.', ...body });
    const code = async (response: request.Test, status: number) =>
      error.parse((await response.expect(status)).body).error.code;
    expect(await code(rewrite({ expected_revision: 2, current_text: 'Nope.' }), 400)).toBe(
      'REWRITE_TARGET_INVALID',
    );
    expect(await code(rewrite({ expected_revision: 1, current_text: 'Start strong.' }), 409)).toBe(
      'REVISION_CONFLICT',
    );

    const requested = captions.parse(
      (await rewrite({ expected_revision: 2, current_text: 'Start strong.' }).expect(202)).body,
    );
    const rewriteId = requested.rewrite?.id ?? '';
    expect(requested.rewrite).toMatchObject({ state: 'queued', caption_revision: 2 });
    expect(await code(rewrite({ expected_revision: 2, current_text: 'Start strong.' }), 409)).toBe(
      'REWRITE_IN_PROGRESS',
    );
    const apply = (option: number, expected_revision: number) =>
      http()
        .post(`${base}/caption/rewrites/${rewriteId}/apply`)
        .send({ option, expected_revision });
    expect(await code(apply(0, 2), 409)).toBe('REWRITE_NOT_AVAILABLE');

    const { input, dependsOn } = await succeed(brandId, requested.rewrite?.operation_id ?? '');
    const captionText = saved.caption?.text ?? '';
    expect(input).toMatchObject({
      target_kind: 'caption',
      field_role: 'hook',
      current_text: 'Start strong.',
      max_chars: 2200 - (captionText.length - 'Start strong.'.length),
      caption: captionText,
    });
    expect(dependsOn).toContainEqual({
      record_type: 'caption_revision',
      record_id: postId,
      revision: 2,
    });
    expect(dependsOn).toContainEqual(expect.objectContaining({ record_type: 'brief_revision' }));
    expect(await db.transaction((tx) => freshness.isFresh(brandId, dependsOn, tx))).toBe(true);

    const options = (await read(base)).rewrite?.result?.options ?? [];
    expect(options).toHaveLength(3);
    const applied = captions.parse((await apply(1, 2).expect(200)).body);
    expect(applied.caption).toEqual({
      revision: 3,
      text: captionText.replace('Start strong.', options[1]?.text ?? ''),
      approved: false,
      fact_ids: [factId],
    });
    expect(applied.post_state).toBe('drafting');
    expect(await proposalState(requested.rewrite?.operation_id ?? '')).toBe('applied');
    expect(await code(apply(1, 2), 409)).toBe('REVISION_CONFLICT');
    // The caption moved on, so the rewrite's caption pin is no longer current.
    expect(await db.transaction((tx) => freshness.isFresh(brandId, dependsOn, tx))).toBe(false);

    // A save without a candidate keeps the facts.
    const edited = captions.parse(
      (
        await http()
          .put(`${base}/caption`)
          .send({ expected_revision: 3, text: 'Short.' })
          .expect(200)
      ).body,
    );
    expect(edited.caption?.fact_ids).toEqual([factId]);
  });

  it('refuses a candidate from another post or an unknown one, and a stale rewrite', async () => {
    const first = await setup();
    const second = await setup();
    const { operationId, candidate } = await generated(first.base, first.brandId);
    const save = (base: string, candidate_id: string) =>
      http()
        .put(`${base}/caption`)
        .send({
          expected_revision: 0,
          text: 'Hook. Body.',
          candidate: { operation_id: operationId, candidate_id },
        });
    expect(error.parse((await save(second.base, candidate.id).expect(400)).body).error.code).toBe(
      'CANDIDATE_NOT_FOUND',
    );
    expect(error.parse((await save(first.base, 'nope').expect(400)).body).error.code).toBe(
      'CANDIDATE_NOT_FOUND',
    );
    await save(first.base, candidate.id).expect(200);

    const requested = captions.parse(
      (
        await http()
          .post(`${first.base}/caption/rewrites`)
          .send({
            expected_revision: 1,
            field_role: 'hook',
            current_text: 'Hook.',
            comment: 'Shorter.',
          })
          .expect(202)
      ).body,
    );
    await succeed(first.brandId, requested.rewrite?.operation_id ?? '', 'stale');
    const shown = await read(first.base);
    expect(shown.rewrite?.result).toBeNull();
    expect(shown.rewrite?.failure).toMatch(/changed/);
    const refused = await http()
      .post(`${first.base}/caption/rewrites/${requested.rewrite?.id ?? ''}/apply`)
      .send({ option: 0, expected_revision: 1 });
    expect(refused.status).toBe(409);
    expect(error.parse(refused.body).error.code).toBe('REWRITE_NOT_AVAILABLE');
  });

  it('refuses approval when a fact the caption states is no longer eligible', async () => {
    const { brandId, postId, base } = await setup();
    const statement = 'Ten years of coaching.';
    const internal = await insertFact(db, {
      brandId,
      statement,
      type: 'credential',
      status: 'confirmed',
      publicUse: 'internal',
    });
    await http()
      .put(`${base}/caption`)
      .send({ expected_revision: 0, text: 'Ten years.' })
      .expect(200);
    await db.insert(postCaptionRevisions).values({
      brandId,
      postId,
      revision: 2,
      briefRevision: 2,
      text: 'Ten years.',
      factIds: [internal.id],
    });
    const refused = await http().post(`${base}/caption/approve`).send({ expected_revision: 2 });
    expect(refused.status).toBe(409);
    const body = error.parse(refused.body);
    expect(body.error.code).toBe('CLAIM_NOT_ELIGIBLE');
    expect(body.error.message).toContain(statement);
    expect((await read(base)).caption?.approved).toBe(false);
  });

  it('never approves a caption against a brief saved while approval waits', async () => {
    const { brandId, postId, base } = await setup();
    await http()
      .put(`${base}/caption`)
      .send({ expected_revision: 0, text: 'Hook. Body.' })
      .expect(200);
    const response = await approveWhile(brandId, postId, base, async (tx) => {
      // What a brief save does, under the post lock: the next revision and `drafting`.
      const [current] = await tx
        .select()
        .from(postBriefRevisions)
        .where(and(eq(postBriefRevisions.postId, postId), eq(postBriefRevisions.revision, 2)));
      if (!current) throw new Error('Missing brief revision');
      await tx
        .insert(postBriefRevisions)
        .values({ ...current, id: undefined, createdAt: undefined, revision: 3 });
      await tx
        .update(posts)
        .set({ currentBriefRevision: 3, state: 'drafting' })
        .where(eq(posts.id, postId));
    });
    expect(response.status).toBe(409);
    expect(error.parse(response.body).error.code).toBe('BRIEF_CHANGED');
    const [post] = await db.select().from(posts).where(eq(posts.id, postId));
    expect(post?.state).toBe('drafting');
    const stored = await db
      .select()
      .from(postCaptionRevisions)
      .where(eq(postCaptionRevisions.postId, postId));
    expect(stored.map((row) => row.approved)).toEqual([false]);
  });

  it('refuses approval when a kept fact is retired while approval waits', async () => {
    const { brandId, postId, base, factId } = await setup();
    await db.insert(postCaptionRevisions).values({
      brandId,
      postId,
      revision: 1,
      briefRevision: 2,
      text: 'Certified coaches.',
      factIds: [factId],
    });
    const response = await approveWhile(brandId, postId, base, async () => {
      await http()
        .post(`/brands/${brandId}/facts/${factId}/retire`)
        .send({ expected_revision: 1 })
        .expect(200);
    });
    expect(response.status).toBe(409);
    expect(error.parse(response.body).error.code).toBe('CLAIM_NOT_ELIGIBLE');
    expect((await read(base)).post_state).toBe('drafting');
  });

  it('keeps a captions result applied when another of its candidates is saved', async () => {
    const { brandId, base } = await setup();
    const { operationId, candidate } = await generated(base, brandId);
    const save = (expected_revision: number) =>
      http()
        .put(`${base}/caption`)
        .send({
          expected_revision,
          text: candidate.caption,
          candidate: { operation_id: operationId, candidate_id: candidate.id },
        });
    await save(0).expect(200);
    await save(1).expect(200);
    expect(await proposalState(operationId)).toBe('applied');
  });

  it('the database refuses to change, delete or truncate a caption revision', async () => {
    const { postId, base } = await setup();
    await http()
      .put(`${base}/caption`)
      .send({ expected_revision: 0, text: 'Hook. Body.' })
      .expect(200);
    const scope = eq(postCaptionRevisions.postId, postId);
    const attempts = [
      () => db.update(postCaptionRevisions).set({ approved: true }).where(scope),
      () => db.delete(postCaptionRevisions).where(scope),
      () =>
        db.execute(
          sql`TRUNCATE post_caption_revisions, designs, design_versions, design_renders, post_design_runs, post_final_approvals`,
        ),
    ];
    for (const attempt of attempts)
      await expect(attempt()).rejects.toMatchObject({
        cause: {
          code: '55000',
          message: 'post_caption_revisions rows are immutable history',
        },
      });
    // PostgreSQL checks the design foreign keys before it runs any TRUNCATE trigger.
    await expect(db.execute(sql`TRUNCATE post_caption_revisions`)).rejects.toMatchObject({
      cause: { code: '0A000' },
    });
    expect((await read(base)).caption).toMatchObject({ revision: 1, approved: false });
  });

  it("refuses caption runs and rewrites for a missing or another brand's operation", async () => {
    const first = await setup();
    const second = await setup();
    // The other brand's captions operation has no rewrite row, and its rewrite operation no run.
    const { operationId: captionsOperation } = await generated(second.base, second.brandId);
    await http()
      .put(`${second.base}/caption`)
      .send({ expected_revision: 0, text: 'Hook. Body.' })
      .expect(200);
    const requested = captions.parse(
      (
        await http()
          .post(`${second.base}/caption/rewrites`)
          .send({ expected_revision: 1, field_role: 'hook', current_text: 'Hook.', comment: 'x' })
          .expect(202)
      ).body,
    );
    const rewriteOperation = requested.rewrite?.operation_id ?? '';
    const foreignKey = { cause: { code: '23503' } };
    const run = (operationId: string) =>
      db.insert(postCaptionRuns).values({
        brandId: first.brandId,
        postId: first.postId,
        operationId,
        briefRevision: 2,
      });
    const rewrite = (operationId: string) =>
      db.insert(postCaptionRewrites).values({
        brandId: first.brandId,
        postId: first.postId,
        operationId,
        captionRevision: 1,
        fieldRole: 'hook',
        currentText: 'Hook.',
      });
    for (const insert of [
      run(randomUUID()),
      run(rewriteOperation),
      rewrite(randomUUID()),
      rewrite(captionsOperation),
    ])
      await expect(insert).rejects.toMatchObject(foreignKey);
  });

  it("is 404 for another brand's post on every caption route, and changes nothing", async () => {
    const owner = await setup();
    const other = await setup();
    const { operationId, candidate } = await generated(owner.base, owner.brandId);
    await http()
      .put(`${owner.base}/caption`)
      .send({
        expected_revision: 0,
        text: `Hook. ${candidate.caption}`,
        candidate: { operation_id: operationId, candidate_id: candidate.id },
      })
      .expect(200);
    const requested = captions.parse(
      (
        await http()
          .post(`${owner.base}/caption/rewrites`)
          .send({ expected_revision: 1, field_role: 'hook', current_text: 'Hook.', comment: 'x' })
          .expect(202)
      ).body,
    );
    const rewriteId = requested.rewrite?.id ?? '';
    await succeed(owner.brandId, requested.rewrite?.operation_id ?? '');
    const before = await read(owner.base);

    const base = `/brands/${other.brandId}/posts/${owner.postId}`;
    const attempts = [
      http().get(`${base}/captions`),
      http().post(`${base}/captions`).send({ expected_brief_revision: 2 }),
      http().post(`${base}/captions/cancel`),
      http()
        .put(`${base}/caption`)
        .send({
          expected_revision: 1,
          text: 'Taken.',
          candidate: { operation_id: operationId, candidate_id: candidate.id },
        }),
      http().post(`${base}/caption/approve`).send({ expected_revision: 1 }),
      http()
        .post(`${base}/caption/rewrites`)
        .send({ expected_revision: 1, field_role: 'hook', current_text: 'Hook.', comment: 'x' }),
      http()
        .post(`${base}/caption/rewrites/${rewriteId}/apply`)
        .send({ option: 0, expected_revision: 1 }),
      http().post(`${base}/caption/rewrites/${rewriteId}/cancel`),
    ];
    for (const attempt of attempts) await attempt.expect(404);
    expect(await read(owner.base)).toEqual(before);

    const repository = app.get(CaptionsRepository);
    expect(await repository.latestCaption(other.brandId, owner.postId)).toBeUndefined();
    expect(await repository.currentCaption(other.brandId, owner.postId)).toBeUndefined();
    expect(await repository.latestRun(other.brandId, owner.postId)).toBeUndefined();
    expect(await repository.latestRewrite(other.brandId, owner.postId)).toBeUndefined();
    expect(await repository.getRewrite(other.brandId, owner.postId, rewriteId)).toBeUndefined();
  });

  it('lets only one of two concurrent saves at the same revision through', async () => {
    const { base } = await setup();
    const save = (text: string) =>
      http().put(`${base}/caption`).send({ expected_revision: 0, text });
    const responses = await Promise.all([save('One.'), save('Two.')]);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
    expect((await read(base)).caption?.revision).toBe(1);
  });

  it('shows an approval as cancelled once the brief changes', async () => {
    const { base } = await setup();
    await http()
      .put(`${base}/caption`)
      .send({ expected_revision: 0, text: 'Hook. Body.' })
      .expect(200);
    await http().post(`${base}/caption/approve`).send({ expected_revision: 1 }).expect(200);
    expect((await read(base)).caption?.approved).toBe(true);
    await http()
      .put(`${base}/brief`)
      .send({
        expected_revision: 2,
        package_version: 1,
        objective_id: 'o1',
        segment_id: 'a1',
        pillar_id: 'p1',
        campaign_id: null,
        cta_id: 'cta1',
        customer_action: 'message',
        prices: [],
      })
      .expect(200);
    const after = await read(base);
    expect(after.caption?.approved).toBe(false);
    expect(after.post_state).toBe('drafting');
  });

  it('counts a fact ID that is not a UUID as ineligible, without a database error', async () => {
    const { brandId, factId } = await setup();
    await expect(
      app.get(ContextBuilder).ineligibleStatements(brandId, [factId, 'not-a-uuid']),
    ).resolves.toEqual(["A fact that can't be found"]);
  });

  it('cancels captions and rewrites while they run, not after', async () => {
    const { brandId, base } = await setup();
    await http().post(`${base}/captions/cancel`).expect(404);
    await http().post(`${base}/captions`).send({ expected_brief_revision: 2 }).expect(202);
    const cancelled = captions.parse(
      (await http().post(`${base}/captions/cancel`).expect(200)).body,
    );
    expect(cancelled.generation?.state).toBe('cancelled');
    await http().post(`${base}/captions/cancel`).expect(200);

    const { operationId } = await generated(base, brandId);
    expect(operationId).not.toBe(cancelled.generation?.operation_id);
    const finished = await http().post(`${base}/captions/cancel`);
    expect(finished.status).toBe(409);
    expect(error.parse(finished.body).error.code).toBe('OPERATION_FINISHED');

    await http()
      .put(`${base}/caption`)
      .send({ expected_revision: 0, text: 'Hook. Body.' })
      .expect(200);
    const requested = captions.parse(
      (
        await http()
          .post(`${base}/caption/rewrites`)
          .send({
            expected_revision: 1,
            field_role: 'hook',
            current_text: 'Hook.',
            comment: 'Shorter.',
          })
          .expect(202)
      ).body,
    );
    const rewriteId = requested.rewrite?.id ?? '';
    const stopped = captions.parse(
      (await http().post(`${base}/caption/rewrites/${rewriteId}/cancel`).expect(200)).body,
    );
    expect(stopped.rewrite?.state).toBe('cancelled');
    await http().post(`${base}/caption/rewrites/${rewriteId}/cancel`).expect(200);
    await http().post(`${base}/caption/rewrites/${randomUUID()}/cancel`).expect(404);

    const again = captions.parse(
      (
        await http()
          .post(`${base}/caption/rewrites`)
          .send({
            expected_revision: 1,
            field_role: 'hook',
            current_text: 'Hook.',
            comment: 'Shorter.',
          })
          .expect(202)
      ).body,
    );
    await succeed(brandId, again.rewrite?.operation_id ?? '');
    const late = await http().post(`${base}/caption/rewrites/${again.rewrite?.id ?? ''}/cancel`);
    expect(late.status).toBe(409);
    expect(error.parse(late.body).error.code).toBe('OPERATION_FINISHED');
  });

  it('shows what a needs_input failure asks for', async () => {
    const { brandId, base } = await setup();
    const started = captions.parse(
      (await http().post(`${base}/captions`).send({ expected_brief_revision: 2 }).expect(202)).body,
    );
    const operationId = started.generation?.operation_id ?? '';
    await db
      .update(aiOperations)
      .set({
        state: 'failed',
        failureCode: 'ai_failed',
        failureReason: 'The AI service could not complete this request.',
        finishedAt: new Date(),
      })
      .where(eq(aiOperations.id, operationId));
    await db.insert(aiOperationDiagnostics).values({
      brandId,
      operationId,
      kind: 'ai_failed',
      details: { code: 'needs_input', retryable: false, needs_input: ['s4.ctas', 's3.segments'] },
    });
    const { generation } = await read(base);
    expect(generation?.failure).toMatch(/more information/);
    expect(generation?.result?.needs_input).toEqual(['s4.ctas', 's3.segments']);
  });
});
