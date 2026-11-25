import { z } from 'zod';
import { contractBody, ingestionBrand, postJson, processing } from '../ingestion-http.js';
import { PipelineHarness, poll } from './harness.js';

const harness = new PipelineHarness();
const questionPath = '/follow-up-questions';
const questionSchema = z.object({
  id: z.uuid(),
  question_id: z.string(),
  field_keys: z.array(z.string()),
  status: z.enum(['open', 'answered', 'dismissed']),
  revision: z.number(),
  answer_revision: z.number().nullable(),
});
const putJson = (body: unknown): RequestInit => ({ ...postJson(body), method: 'PUT' });

beforeAll(() => harness.start());
afterAll(() => harness.stop());

async function questions(brand: string) {
  return z
    .object({ questions: z.array(questionSchema) })
    .parse(
      await contractBody(
        await harness.requestBrand(brand, questionPath),
        200,
        'api-follow-up-questions',
      ),
    ).questions;
}

async function trigger(brand: string) {
  return z
    .object({ operation_id: z.uuid() })
    .parse(
      await contractBody(
        await harness.requestBrand(brand, `${questionPath}/generate`, { method: 'POST' }),
        202,
        'api-operation-created',
      ),
    ).operation_id;
}

async function waitForGeneration(brand: string, id: string) {
  const read = async () =>
    z
      .object({ state: z.string(), proposal: z.unknown() })
      .parse(
        await contractBody(
          await harness.requestBrand(brand, `/operations/${id}`),
          200,
          'api-operation',
        ),
      );
  return poll(read, ({ state }) => state !== 'running' && state !== 'queued', 10_000, 100);
}

async function nextAction(brand: string) {
  return contractBody(
    await harness.requestBrand(brand, '/dashboard/next-action'),
    200,
    'api-dashboard-next-action',
  );
}

function saveStrategy(
  brand: string,
  questionId: string,
  revision: number,
  value: object,
  decideLater = false,
) {
  return harness.requestBrand(
    brand,
    `/strategy/answers/${questionId}`,
    putJson({
      expected_revision: revision,
      value,
      decide_later: decideLater,
    }),
  );
}

it('runs one manual generation, caps open questions and writes a linked strategy revision without overwriting', async () => {
  await harness.stopWorker();
  const brand = await ingestionBrand(harness, 'Manual Follow-up E2E');
  const other = await ingestionBrand(harness, 'Other Follow-up E2E');
  await contractBody(
    await saveStrategy(
      brand,
      'B1',
      0,
      { 'p.name.variants': [{ id: 'alt', spelling: 'Manual' }] },
      true,
    ),
    200,
    'api-strategy-answer',
  );
  const [id, duplicate] = await Promise.all([trigger(brand), trigger(brand)]);
  expect(id).toBe(duplicate);
  await harness.startWorker();
  expect(await waitForGeneration(brand, id)).toMatchObject({
    state: 'succeeded',
    proposal: { state: 'available' },
  });
  const initial = await questions(brand);
  expect(initial).toHaveLength(3);
  const name = initial.find(({ question_id }) => question_id === 'B1');
  const offer = initial.find(({ question_id }) => question_id === 'B2');
  const products = initial.find(({ question_id }) => question_id === 'B3');
  if (!name || !offer || !products) throw new Error('Expected the three brand basics gaps');
  expect(await questions(other)).toEqual([]);
  expect(await nextAction(brand)).toMatchObject({ kind: 'answer_follow_up' });
  expect(await nextAction(other)).toMatchObject({ kind: 'review_strategy_section' });
  const edit = (owner: string, id: string, action: string, body: unknown) =>
    harness.requestBrand(owner, `${questionPath}/${id}/${action}`, postJson(body));
  await contractBody(
    await edit(other, products.id, 'dismiss', { expected_revision: 1 }),
    404,
    'api-error',
  );
  await contractBody(
    await edit(other, products.id, 'answer', { expected_revision: 1, value: {} }),
    404,
    'api-error',
  );
  await contractBody(await harness.requestBrand(other, `/operations/${id}`), 404, 'api-error');
  expect(
    await contractBody(
      await harness.requestBrand(brand, `${questionPath}/generate`, { method: 'POST' }),
      409,
      'api-error',
    ),
  ).toMatchObject({ error: { code: 'FOLLOW_UP_LIMIT' } });
  expect(
    await contractBody(
      await edit(brand, products.id, 'dismiss', { expected_revision: 9 }),
      409,
      'api-error',
    ),
  ).toMatchObject({ error: { code: 'REVISION_CONFLICT' } });
  expect(
    await contractBody(
      await edit(brand, products.id, 'dismiss', { expected_revision: 1 }),
      200,
      'api-follow-up-question',
    ),
  ).toMatchObject({
    status: 'dismissed',
    revision: 2,
    answer_revision: null,
  });
  expect(
    await contractBody(
      await edit(brand, products.id, 'dismiss', { expected_revision: 2 }),
      409,
      'api-error',
    ),
  ).toMatchObject({ error: { code: 'FOLLOW_UP_CLOSED' } });
  const replacement = await trigger(brand);
  expect(await waitForGeneration(brand, replacement)).toMatchObject({
    state: 'succeeded',
    proposal: { state: 'available', output: { questions: [expect.any(Object)] } },
  });
  const filled = (await questions(brand)).filter(({ status }) => status === 'open');
  expect(filled).toHaveLength(3);
  expect(filled.some(({ question_id }) => question_id === 'B3')).toBe(false);

  await contractBody(
    await edit(brand, name.id, 'answer', {
      expected_revision: 1,
      value: { 'p.geo': ['Invalid field'] },
    }),
    400,
    'api-error',
  );
  const answer = { expected_revision: 1, value: { 'p.name.display': 'Verified Brand' } };
  const attempts = await Promise.all([
    edit(brand, name.id, 'answer', answer),
    edit(brand, name.id, 'answer', answer),
  ]);
  const success = attempts.find(({ ok }) => ok);
  const conflict = attempts.find(({ ok }) => !ok);
  if (!success || !conflict) throw new Error('Expected one save and one conflict');
  expect(await contractBody(success, 200, 'api-follow-up-question')).toMatchObject({
    status: 'answered',
    revision: 2,
    answer_revision: 2,
  });
  expect(await contractBody(conflict, 409, 'api-error')).toMatchObject({
    error: { code: 'ANSWER_EXISTS' },
  });
  const analysis = await poll(
    async () =>
      z
        .object({
          answer_revision: z.number(),
          analysis: z.object({ statements: z.array(z.unknown()) }).nullable(),
        })
        .parse(
          await contractBody(
            await harness.requestBrand(brand, '/strategy/answers/B1/analysis'),
            200,
            'api-strategy-analysis',
          ),
        ),
    ({ analysis }) => analysis !== null,
    10_000,
  );
  expect(analysis).toMatchObject({
    answer_revision: 2,
    analysis: { statements: [{ quote: expect.stringContaining('Verified Brand') as unknown }] },
  });

  await contractBody(
    await saveStrategy(brand, 'B2', 0, { 'p.offer.oneliner': 'Verified offer' }),
    200,
    'api-strategy-answer',
  );
  expect((await questions(brand)).find(({ id }) => id === offer.id)).toMatchObject({
    status: 'answered',
    answer_revision: 1,
  });
  expect(
    await contractBody(
      await edit(brand, offer.id, 'answer', {
        expected_revision: 1,
        value: { 'p.offer.oneliner': 'Overwrite attempt' },
      }),
      409,
      'api-error',
    ),
  ).toMatchObject({ error: { code: 'ANSWER_EXISTS' } });

  const saved = await contractBody(
    await harness.requestBrand(brand, '/strategy/answers'),
    200,
    'api-strategy-answers',
  );
  const savedAnswers = z
    .object({ answers: z.array(z.object({ question_id: z.string() }).loose()) })
    .parse(saved).answers;
  expect(savedAnswers.find(({ question_id }) => question_id === 'B1')).toMatchObject({
    state: 'answered',
    revision: 2,
    value: {
      'p.name.display': 'Verified Brand',
      'p.name.variants': [{ id: 'alt', spelling: 'Manual' }],
    },
  });
  expect(savedAnswers.find(({ question_id }) => question_id === 'B2')).toMatchObject({
    state: 'answered',
    revision: 1,
    value: { 'p.offer.oneliner': 'Verified offer' },
  });
});

it('keeps late follow-ups for unanswered targets when strategy answers are saved', async () => {
  await harness.stopWorker();
  const brand = await ingestionBrand(harness, 'Stale Follow-up E2E');
  const id = await trigger(brand);
  await contractBody(
    await saveStrategy(brand, '2.1', 0, { 's2.central_insight': 'An unrelated answer' }),
    200,
    'api-strategy-answer',
  );
  await contractBody(
    await saveStrategy(brand, 'B1', 0, { 'p.name.display': 'Saved first' }),
    200,
    'api-strategy-answer',
  );
  await harness.startWorker();
  expect(await waitForGeneration(brand, id)).toMatchObject({
    state: 'succeeded',
    proposal: { state: 'available' },
  });
  expect((await questions(brand)).map(({ question_id }) => question_id).sort()).toEqual([
    'B2',
    'B3',
  ]);
});

it('generates questions after ingestion settles and prioritizes usage and reviewable evidence', async () => {
  await harness.stopWorker();
  const brand = await ingestionBrand(harness, 'Quiet Follow-up E2E');
  const addNote = async (name: string, text: string) =>
    z
      .object({ file: z.object({ id: z.uuid() }) })
      .parse(
        await contractBody(
          await harness.requestBrand(brand, '/notes', postJson({ name, text })),
          201,
          'api-source-file-detail',
        ),
      ).file.id;
  const first = await addNote('Opening hours', 'Group sessions are available every Monday.');
  const second = await addNote('Membership', 'Annual memberships include free weekend classes.');
  expect(await questions(brand)).toEqual([]);
  expect(await nextAction(brand)).toMatchObject({ kind: 'review_file_usage' });
  await harness.startWorker();
  for (const file of [first, second]) {
    await poll(
      () => processing(harness, brand, file),
      (entry) => entry?.state === 'ready_for_review',
      10_000,
    );
    const path = `/files/${file}/revisions/1/usage`;
    await contractBody(
      await harness.requestBrand(
        brand,
        path,
        putJson({
          expected_revision: null,
          decision: 'reference_only',
          rights_confirmed: false,
        }),
      ),
      200,
      'api-source-usage-decision',
    );
  }
  expect(await nextAction(brand)).toMatchObject({ kind: 'review_evidence' });
  expect(
    await poll(
      () => questions(brand),
      (rows) => rows.length === 3,
      12_000,
    ),
  ).toHaveLength(3);
  expect(await nextAction(brand)).toMatchObject({ kind: 'review_evidence' });
  for (const file of [first, second]) {
    await contractBody(
      await harness.requestBrand(
        brand,
        `/files/${file}/revisions/1/usage`,
        putJson({
          expected_revision: 1,
          decision: 'do_not_use',
          rights_confirmed: false,
        }),
      ),
      200,
      'api-source-usage-decision',
    );
  }
  expect(await nextAction(brand)).toMatchObject({ kind: 'answer_follow_up' });
});
