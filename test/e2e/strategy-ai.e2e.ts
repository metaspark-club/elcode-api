import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { z } from 'zod';
import { aiOperations } from '../../src/db/schema/ai-integration.js';
import { answerAnalyses } from '../../src/db/schema/strategy-ai.js';
import { strategyAnswerRevisions } from '../../src/db/schema/strategy.js';
import { facts } from '../../src/db/schema/facts.js';
import { evidenceReviewLog } from '../../src/db/schema/ingestion.js';
import { contractBody, ingestionBrand, postJson, processing } from '../ingestion-http.js';
import { PipelineHarness, poll } from './harness.js';

const suggestionsSchema = z.object({
  suggestions: z.array(
    z
      .object({
        id: z.uuid(),
        question_id: z.string(),
        text: z.string(),
        stale: z.boolean(),
        status: z.string(),
      })
      .loose(),
  ),
});
const operationSchema = z.object({
  state: z.string(),
  failure: z.unknown(),
  proposal: z.unknown(),
});
const error = (code: string) => ({ error: { code } });

function strategy(harness: PipelineHarness, brandId: string) {
  const request = (path: string, options?: RequestInit) =>
    harness.requestBrand(brandId, `/strategy${path}`, options);
  const send = (path: string, body: unknown) => request(path, postJson(body));
  const save = async (
    question: string,
    revision: number,
    value: object,
    decideLater = false,
    suggestionId?: string,
  ) =>
    contractBody(
      await request(`/answers/${question}`, {
        ...postJson({
          expected_revision: revision,
          value,
          decide_later: decideLater,
          suggestion_id: suggestionId,
        }),
        method: 'PUT',
      }),
      200,
      'api-strategy-answer',
    );
  const generate = (section: string) => send('/suggestions/generate', { section_id: section });
  const suggest = async (section: string, timeout = 10_000) => {
    const response = await generate(section);
    const { operation_ids } = z
      .object({ operation_ids: z.array(z.uuid()) })
      .parse(await contractBody(response, 202, 'api-strategy-suggestions-generated'));
    return {
      ids: operation_ids,
      finished: () =>
        Promise.all(
          operation_ids.map((id) =>
            poll(
              async () =>
                operationSchema.parse(
                  await contractBody(
                    await harness.requestBrand(brandId, `/operations/${id}`),
                    200,
                    'api-operation',
                  ),
                ),
              ({ state }) => ['succeeded', 'failed', 'cancelled'].includes(state),
              timeout,
            ),
          ),
        ),
    };
  };
  return {
    generate,
    suggest,
    save,
    send,
    list: async () =>
      suggestionsSchema.parse(
        await contractBody(await request('/suggestions'), 200, 'api-strategy-suggestions'),
      ).suggestions,
    answer: async (question: string) =>
      z
        .object({ answers: z.array(z.object({ question_id: z.string() }).loose()) })
        .parse(await contractBody(await request('/answers'), 200, 'api-strategy-answers'))
        .answers.find(({ question_id }) => question_id === question),
    analysis: async (question: string) =>
      z
        .object({
          question_id: z.string(),
          answer_revision: z.number(),
          analysis: z
            .object({ statements: z.array(z.unknown()) })
            .loose()
            .nullable(),
        })
        .parse(
          await contractBody(
            await request(`/answers/${question}/analysis`),
            200,
            'api-strategy-analysis',
          ),
        ),
  };
}

async function createReadyNote(
  harness: PipelineHarness,
  brandId: string,
  text: string,
  timeout = 10_000,
) {
  const note = await harness.requestBrand(
    brandId,
    '/notes',
    postJson({ name: 'Brand research', text }),
  );
  const {
    file,
    revisions: [revision],
  } = z
    .object({ file: z.object({ id: z.uuid() }), revisions: z.tuple([z.object({ id: z.uuid() })]) })
    .parse(await contractBody(note, 201, 'api-source-file-detail'));
  const state = await poll(
    () => processing(harness, brandId, file.id),
    (file) => file?.state === 'ready_for_review' || file?.state === 'failed',
    timeout,
  );
  expect(state).toMatchObject({ state: 'ready_for_review' });
  return { fileId: file.id, revisionId: revision.id };
}

async function allowSourceUse(harness: PipelineHarness, brandId: string, fileId: string) {
  await contractBody(
    await harness.requestBrand(brandId, `/files/${fileId}/revisions/1/usage`, {
      ...postJson({ expected_revision: null, decision: 'use_in_posts', rights_confirmed: true }),
      method: 'PUT',
    }),
    200,
    'api-source-usage-decision',
  );
}

describe('strategy suggestions and answer analysis with the mock AI', () => {
  const harness = new PipelineHarness();
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const db = drizzle(pool);

  beforeAll(async () => {
    await harness.start();
    await harness.startWorker();
  });

  afterAll(async () => {
    try {
      await harness.stop();
    } finally {
      await pool.end();
    }
  });

  it('generates and applies brand-scoped suggestions using the cited evidence review status', async () => {
    const brandId = await ingestionBrand(harness, `Strategy ${randomUUID()}`);
    const otherId = await ingestionBrand(harness, `Other strategy ${randomUUID()}`);
    const api = strategy(harness, brandId);
    const other = strategy(harness, otherId);
    await db.insert(facts).values({
      brandId,
      statement: 'Hand-entered fact without a source.',
      type: 'offer',
      status: 'confirmed',
      publicUse: 'yes',
    });
    expect(await contractBody(await api.generate('s1'), 409, 'api-error')).toMatchObject(
      error('NO_EVIDENCE'),
    );

    const quote = 'Fitness studio with 30 certified coaches.';
    const { fileId, revisionId } = await createReadyNote(harness, brandId, quote);
    await api.save('1.3', 0, {}, true);

    const [initial, duplicate] = await Promise.all([api.suggest('s1'), api.suggest('s1')]);
    expect(initial.ids).toHaveLength(1);
    expect(duplicate.ids).toEqual(initial.ids);
    expect(await initial.finished()).toMatchObject([
      {
        state: 'succeeded',
        proposal: {
          output: {
            unanswerable: expect.arrayContaining([
              's1.competitors',
              's1.sources',
              's1.research_limits',
            ]) as unknown,
          },
        },
      },
    ]);
    const [plain] = await api.list();
    if (!plain) throw new Error('Expected a suggestion');
    expect(plain).toMatchObject({
      question_id: '1.1',
      field_key: 's1.category.name',
      stale: false,
      status: 'open',
      text: quote,
      sources: [
        {
          source_revision_id: revisionId,
          file_id: fileId,
          revision: 1,
          quote,
          review_status: 'proposed',
        },
      ],
    });
    expect(await api.answer('1.1')).toMatchObject({
      question_id: '1.1',
      revision: 0,
      value: {},
      state: 'suggested',
    });
    expect(await api.answer('1.2')).toMatchObject({ revision: 0, state: 'empty', value: {} });
    expect((await api.suggest('s1')).ids).toEqual(initial.ids);
    expect(await api.list()).toHaveLength(1);
    const review = await api.send('/sections/s1/review', {
      answer_revisions: { '1.1': 0, '1.2': 0, '1.3': 1 },
    });
    expect(await contractBody(review, 409, 'api-error')).toMatchObject(error('SECTION_NOT_READY'));
    expect(await other.list()).toEqual([]);
    expect(await contractBody(await other.generate('s1'), 409, 'api-error')).toMatchObject(
      error('NO_EVIDENCE'),
    );
    for (const [action, body] of [
      ['accept', { expected_revision: 0 }],
      ['dismiss', {}],
    ] as const) {
      expect(
        await contractBody(
          await other.send(`/suggestions/${plain.id}/${action}`, body),
          404,
          'api-error',
        ),
      ).toMatchObject(error('NOT_FOUND'));
    }
    expect(
      await contractBody(
        await api.send(`/suggestions/${plain.id}/accept`, { expected_revision: 0 }),
        409,
        'api-error',
      ),
    ).toMatchObject(error('REVIEW_EVIDENCE_FIRST'));
    expect(await api.answer('1.1')).toMatchObject({ revision: 0, state: 'suggested', value: {} });

    await allowSourceUse(harness, brandId, fileId);
    const {
      sources: [{ evidence_id: evidenceId }],
    } = z.object({ sources: z.tuple([z.object({ evidence_id: z.uuid() })]) }).parse(plain);
    const { fact } = z.object({ fact: z.object({ id: z.uuid() }) }).parse(
      await contractBody(
        await harness.requestBrand(
          brandId,
          `/evidence/${evidenceId}/confirm`,
          postJson({
            expected_revision: 1,
            statement: quote,
            type: 'proof',
            support_level: 'documented',
            public_use: 'yes',
          }),
        ),
        200,
        'api-evidence-confirmation',
      ),
    );
    expect(await api.list()).toMatchObject([
      {
        id: plain.id,
        sources: [{ evidence_id: evidenceId, review_status: 'confirmed' }],
      },
    ]);
    expect(
      await contractBody(
        await api.send(`/suggestions/${plain.id}/accept`, { expected_revision: 0 }),
        200,
        'api-strategy-answer',
      ),
    ).toMatchObject({
      question_id: '1.1',
      state: 'answered',
      revision: 1,
      value: { 's1.category.name': quote },
    });

    const analysis = await poll(
      () => api.analysis('1.1'),
      ({ analysis }) => analysis !== null,
      10_000,
    );
    expect(analysis).toMatchObject({
      answer_revision: 1,
      analysis: { statements: [{ quote }], claims: [{ quote, needs_evidence: true }] },
    });
    expect(await other.analysis('1.1')).toEqual({
      question_id: '1.1',
      answer_revision: 0,
      analysis: null,
    });

    await db
      .update(facts)
      .set({ publicUse: 'internal', revision: 2 })
      .where(and(eq(facts.brandId, brandId), eq(facts.id, fact.id)));
    await createReadyNote(harness, brandId, 'Comparable local studios offer group classes.');
    await db
      .update(aiOperations)
      .set({ finishedAt: new Date(0) })
      .where(and(eq(aiOperations.brandId, brandId), eq(aiOperations.id, initial.ids[0] ?? '')));
    const structured = await api.suggest('s1');
    expect(await structured.finished()).toMatchObject([{ state: 'succeeded' }]);
    const competitor = (await api.list()).find((item) => item.question_id === '1.2');
    if (!competitor) throw new Error('Expected a structured suggestion');
    expect(competitor).toMatchObject({ sources: [{ review_status: 'proposed' }] });
    expect(
      await contractBody(
        await api.send(`/suggestions/${competitor.id}/accept`, { expected_revision: 0 }),
        409,
        'api-error',
      ),
    ).toMatchObject(error('EDIT_REQUIRED'));
    const rows = [{ id: 'row-1', name: 'Comparable studio', type: 'direct' }];
    expect(
      await api.save('1.2', 0, { 's1.competitors': rows }, false, competitor.id),
    ).toMatchObject({ state: 'answered', value: { 's1.competitors': rows } });
    expect(await api.list()).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: competitor.id, status: 'accepted' })]),
    );
  }, 40_000);

  it.each(['confirm', 'correct', 'reject', 'keep', 'dismiss'] as const)(
    'rechecks an existing citation after evidence review: %s',
    async (decision) => {
      const brandId = await ingestionBrand(harness, `Strategy review ${randomUUID()}`);
      const api = strategy(harness, brandId);
      const conditionDecision =
        decision === 'keep' || decision === 'dismiss' ? decision : undefined;
      const quote = conditionDecision
        ? 'Free trial sessions are available only for children under 12.'
        : 'Fitness studio with 30 certified coaches.';
      const { fileId } = await createReadyNote(harness, brandId, quote);
      await allowSourceUse(harness, brandId, fileId);
      const initial = await api.suggest('s1');
      expect(await initial.finished()).toMatchObject([{ state: 'succeeded' }]);
      const suggestion = (await api.list()).find(({ question_id }) => question_id === '1.1');
      const {
        sources: [citation],
      } = z.object({ sources: z.tuple([z.object({ evidence_id: z.uuid() })]) }).parse(suggestion);
      if (!suggestion) throw new Error('Expected a strategy suggestion');
      const path = `/evidence/${citation.evidence_id}`;
      if (decision === 'reject') {
        await contractBody(
          await harness.requestBrand(brandId, `${path}/reject`, postJson({ expected_revision: 1 })),
          200,
          'api-evidence-item',
        );
        expect((await api.suggest('s1')).ids).toEqual(initial.ids);
      } else {
        const confirmation = {
          expected_revision: 1,
          statement: decision === 'correct' ? 'Fitness studio with 20 certified coaches.' : quote,
          type: 'proof',
          support_level: 'documented',
          public_use: 'yes',
        };
        if (conditionDecision) {
          const response = await harness.requestBrand(
            brandId,
            `${path}/confirm`,
            postJson(confirmation),
          );
          expect(await contractBody(response, 400, 'api-error')).toMatchObject(
            error('CONDITION_DECISION_REQUIRED'),
          );
        }
        const condition = decision === 'keep' ? 'For children under 10' : null;
        const result = await contractBody(
          await harness.requestBrand(
            brandId,
            `${path}/confirm`,
            postJson({
              ...confirmation,
              ...(conditionDecision && {
                condition_decision: conditionDecision,
                condition,
                reviewed_by: 'Casey',
              }),
            }),
          ),
          200,
          'api-evidence-confirmation',
        );
        if (conditionDecision) {
          expect(result).toMatchObject({
            fact: { condition, public_use: decision === 'keep' ? 'conditional' : 'yes' },
          });
          const [audit] = await db
            .select()
            .from(evidenceReviewLog)
            .where(
              and(
                eq(evidenceReviewLog.brandId, brandId),
                eq(evidenceReviewLog.evidenceId, citation.evidence_id),
              ),
            );
          expect(audit).toMatchObject({
            conditionDecision,
            confirmation: { condition },
            reviewedBy: 'Casey',
          });
          expect(audit?.reviewedAt).toBeInstanceOf(Date);
        }
      }
      const fresh = decision === 'confirm' || Boolean(conditionDecision);
      expect((await api.list()).find(({ id }) => id === suggestion.id)).toMatchObject(
        fresh ? { stale: false, sources: [{ review_status: 'confirmed' }] } : { stale: true },
      );
      const accepted = await api.send(`/suggestions/${suggestion.id}/accept`, {
        expected_revision: 0,
      });
      if (fresh) {
        expect(await contractBody(accepted, 200, 'api-strategy-answer')).toMatchObject({
          revision: 1,
          value: { 's1.category.name': suggestion.text },
        });
      } else {
        expect(await contractBody(accepted, 409, 'api-error')).toMatchObject(
          error('SUGGESTION_STALE'),
        );
        expect(await api.answer('1.1')).toMatchObject({ revision: 0, state: 'empty' });
      }
    },
    40_000,
  );

  it('clears suggested state when dismissed and detects later loss of source eligibility', async () => {
    const brandId = await ingestionBrand(harness, `Strategy dismissal ${randomUUID()}`);
    const api = strategy(harness, brandId);
    const { fileId } = await createReadyNote(harness, brandId, 'A studio for new runners.');
    const initial = await api.suggest('s2');
    expect(await initial.finished()).toMatchObject([{ state: 'succeeded' }]);
    const insight = (await api.list()).find((item) => item.question_id === '2.1');
    if (!insight) throw new Error('Expected an insight suggestion');
    await db
      .update(aiOperations)
      .set({ finishedAt: new Date(0) })
      .where(and(eq(aiOperations.brandId, brandId), eq(aiOperations.id, initial.ids[0] ?? '')));
    const later = await api.suggest('s2');
    expect(later.ids).toContain(initial.ids[0]);
    await later.finished();
    expect(
      (await api.list()).filter(({ question_id }) => question_id === '2.1').map(({ id }) => id),
    ).toEqual([insight.id]);
    expect(
      await contractBody(
        await api.send(`/suggestions/${insight.id}/dismiss`, {}),
        200,
        'api-strategy-suggestion',
      ),
    ).toMatchObject({
      status: 'dismissed',
      stale: false,
      sources: [{ review_status: 'proposed' }],
    });
    expect(await api.answer('2.1')).toMatchObject({
      question_id: '2.1',
      revision: 0,
      state: 'empty',
    });

    expect(await (await api.suggest('basics')).finished()).toMatchObject([
      { state: 'succeeded' },
      { state: 'succeeded' },
    ]);
    const basic = (await api.list()).find((item) => item.question_id === 'B1');
    if (!basic) throw new Error('Expected a brand name suggestion');
    await contractBody(
      await harness.requestBrand(brandId, `/files/${fileId}/revisions/1/usage`, {
        ...postJson({ expected_revision: null, decision: 'do_not_use', rights_confirmed: false }),
        method: 'PUT',
      }),
      200,
      'api-source-usage-decision',
    );
    expect((await api.list()).find(({ id }) => id === basic.id)).toMatchObject({ stale: true });
    expect(
      await contractBody(
        await api.send(`/suggestions/${basic.id}/accept`, { expected_revision: 0 }),
        409,
        'api-error',
      ),
    ).toMatchObject(error('SUGGESTION_STALE'));
  }, 40_000);

  it('keeps late suggestions stale and analyses only the latest answer revision', async () => {
    const brandId = await ingestionBrand(harness, `Strategy revision ${randomUUID()}`);
    const api = strategy(harness, brandId);
    await createReadyNote(harness, brandId, 'The studio has a covered running track.');
    await harness.stopWorker();
    const racing = await api.suggest('s2');
    await api.save('2.1', 0, { 's2.central_insight': 'We tested 20 locations.' });
    const latestText = 'We tested 35 locations before launch.';
    await api.save('2.1', 1, { 's2.central_insight': latestText });
    expect(await api.analysis('2.1')).toEqual({
      question_id: '2.1',
      answer_revision: 2,
      analysis: null,
    });
    const [cancelled] = await db
      .select({ state: aiOperations.state, aiId: aiOperations.aiOperationId })
      .from(strategyAnswerRevisions)
      .innerJoin(
        aiOperations,
        and(
          eq(aiOperations.brandId, strategyAnswerRevisions.brandId),
          sql`${aiOperations.requestId} = ${strategyAnswerRevisions.id}::text`,
        ),
      )
      .where(
        and(
          eq(strategyAnswerRevisions.brandId, brandId),
          eq(strategyAnswerRevisions.questionId, '2.1'),
          eq(strategyAnswerRevisions.revision, 1),
        ),
      );
    expect(cancelled).toEqual({ state: 'cancelled', aiId: null });
    await harness.startWorker();
    expect(await racing.finished()).toMatchObject([
      { state: 'succeeded', proposal: { state: 'stale' } },
    ]);
    const stale = (await api.list()).find(
      (item) => item.question_id === '2.1' && item.status === 'open',
    );
    if (!stale) throw new Error('Expected to retain a stale result');
    expect(stale.stale).toBe(true);
    expect(
      await contractBody(
        await api.send(`/suggestions/${stale.id}/accept`, { expected_revision: 0 }),
        409,
        'api-error',
      ),
    ).toMatchObject(error('REVISION_CONFLICT'));
    expect(await api.answer('2.1')).toMatchObject({
      question_id: '2.1',
      state: 'answered',
      value: { 's2.central_insight': latestText },
    });
    expect(
      await poll(
        () => api.analysis('2.1'),
        ({ analysis }) => analysis !== null,
        10_000,
      ),
    ).toMatchObject({ answer_revision: 2, analysis: { statements: [{ quote: latestText }] } });
    const analyses = await db
      .select({ revision: answerAnalyses.answerRevision })
      .from(answerAnalyses)
      .where(and(eq(answerAnalyses.brandId, brandId), eq(answerAnalyses.questionId, '2.1')));
    expect(analyses).toEqual([{ revision: 2 }]);
  }, 40_000);
});

const realTest = process.env.STRATEGY_AI_REAL_E2E === '1' ? it : it.skip;

realTest(
  'runs strategy generation and answer analysis through the real ingestion service',
  async () => {
    const harness = new PipelineHarness();
    try {
      await harness.start({}, {}, process.env.STRATEGY_AI_REAL_URL ?? 'http://127.0.0.1:8001');
      await harness.startWorker();
      const brandId = await ingestionBrand(harness, `Real strategy ${randomUUID()}`);
      await createReadyNote(
        harness,
        brandId,
        'Summit Racquet Club is the official display name for this brand.',
        120_000,
      );
      const api = strategy(harness, brandId);
      expect(await (await api.suggest('basics', 120_000)).finished()).toMatchObject([
        { state: 'succeeded' },
        { state: 'succeeded' },
      ]);
      const suggestions = await api.list();
      expect(suggestions).toEqual(
        expect.arrayContaining([expect.objectContaining({ question_id: 'B1', stale: false })]),
      );
      const text = 'The club has 30 regulation courts available to members.';
      await api.save('B2', 0, { 'p.offer.oneliner': text });
      const result = await poll(
        () => api.analysis('B2'),
        ({ analysis }) => analysis !== null,
        120_000,
        500,
      );
      expect(result.analysis?.statements.length).toBeGreaterThan(0);
    } finally {
      await harness.stop();
    }
  },
  375_000,
);
