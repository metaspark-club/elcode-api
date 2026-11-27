import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { z } from 'zod';
import { AiOperationsRepository } from '../src/ai-integration/ai-operations.repository.js';
import { AiOperationsService } from '../src/ai-integration/ai-operations.service.js';
import { InputSnapshotsRepository } from '../src/ai-integration/input-snapshots.repository.js';
import { OutboxRepository } from '../src/ai-integration/outbox.repository.js';
import { parseConfig } from '../src/config/config.js';
import { BrandsRepository } from '../src/db/brands.repository.js';
import { aiOperations, outboxEvents } from '../src/db/schema/ai-integration.js';
import { IngestionRepository } from '../src/ingestion/ingestion.repository.js';
import { FollowUpBatchesRepository } from '../src/knowledge/follow-up-batches.repository.js';
import { generateQuestions } from '../src/knowledge/follow-up-question.rules.js';
import { FollowUpQuestionsRepository } from '../src/knowledge/follow-up-questions.repository.js';
import { StrategyAnswersRepository } from '../src/strategy/strategy-answers.repository.js';
import { StrategyPackageRepository } from '../src/strategy/strategy-package.repository.js';
import {
  buildDraftPackageContent,
  currentAnswers,
} from '../src/strategy/strategy-package.rules.js';
import { followUpGeneration } from './follow-up-generation.js';

const config = parseConfig(process.env);
const pool = new Pool({ connectionString: config.DATABASE_URL });
const db = drizzle(pool);
const brands = new BrandsRepository(db);
const answers = new StrategyAnswersRepository(db);
const packages = new StrategyPackageRepository(db);
const operations = new AiOperationsRepository(db, config);
const snapshots = new InputSnapshotsRepository(db);
const batches = new FollowUpBatchesRepository(db);
const questions = new FollowUpQuestionsRepository(db);
const generation = followUpGeneration(
  db,
  config,
  new AiOperationsService(db, snapshots, operations, new OutboxRepository(db)),
  new IngestionRepository(db),
);

const newBrand = (name: string) => brands.create({ slug: randomUUID(), name });

afterAll(() => pool.end());

it('uses the published summary with current draft gaps and coalesces simultaneous generation', async () => {
  const { id: brand } = await newBrand('Published context');
  const first = await answers.append(brand, {
    questionId: 'B2',
    expectedRevision: 0,
    state: 'answered',
    value: { 'p.offer.oneliner': 'Published offer' },
  });
  await db.transaction((tx) =>
    packages.insertVersion(
      brand,
      {
        number: 1,
        content: buildDraftPackageContent(currentAnswers([first]), new Map(), new Map(), new Map()),
      },
      tx,
    ),
  );
  await answers.append(brand, {
    questionId: 'B2',
    expectedRevision: 1,
    state: 'decide_later',
    value: {},
  });

  const results = await Promise.all([generation.manual(brand), generation.manual(brand)]);
  expect(results[0]).toEqual(results[1]);
  const [operation] = await db
    .select()
    .from(aiOperations)
    .where(and(eq(aiOperations.brandId, brand), eq(aiOperations.type, generateQuestions)));
  if (!operation) throw new Error('Missing generated operation');
  expect(results[0]).toEqual({ operation_id: operation.id });
  const snapshot = await snapshots.getById(brand, operation.snapshotId);
  expect(snapshot).toMatchObject({
    dependsOn: [],
    input: {
      already_asked: [],
      conflicts: [],
    },
  });
  const input = z
    .object({
      brand_summary: z.string(),
      gaps: z.array(z.object({ field_key: z.string() })),
    })
    .parse(snapshot?.input);
  expect(input.brand_summary).toContain('Published offer');
  expect(input.gaps.map(({ field_key }) => field_key)).toContain('p.offer.oneliner');
  expect(
    await db
      .select({ operationId: outboxEvents.operationId })
      .from(outboxEvents)
      .where(eq(outboxEvents.brandId, brand)),
  ).toEqual([{ operationId: operation.id }]);
});

it('keeps a pending quiet batch brand-scoped and consumes it atomically with generation', async () => {
  const { id: brand } = await newBrand('Settled batch');
  const { id: other } = await newBrand('Unrelated batch');
  await db.transaction((tx) => batches.schedule(brand, tx));
  const early = new Date(Date.now() - 3000);
  const elapsed = new Date(Date.now() + 3000);
  await generation.afterQuietPeriod(brand, early);
  await generation.afterQuietPeriod(other, elapsed);
  expect(
    await db
      .select()
      .from(aiOperations)
      .where(and(eq(aiOperations.type, generateQuestions), eq(aiOperations.brandId, brand))),
  ).toHaveLength(0);
  expect(
    await db
      .select()
      .from(aiOperations)
      .where(and(eq(aiOperations.type, generateQuestions), eq(aiOperations.brandId, other))),
  ).toHaveLength(0);

  await Promise.all([
    generation.afterQuietPeriod(brand, elapsed),
    generation.afterQuietPeriod(brand, elapsed),
  ]);
  expect(
    await db
      .select()
      .from(aiOperations)
      .where(and(eq(aiOperations.type, generateQuestions), eq(aiOperations.brandId, brand))),
  ).toHaveLength(1);
  expect((await batches.pending(elapsed)).some(({ brandId }) => brandId === brand)).toBe(false);
});

it('enforces same-brand operation and answer links in the database', async () => {
  const { id: brand } = await newBrand('Follow-up owner');
  const { id: other } = await newBrand('Other answer owner');
  const { operation_id: operationId } = await generation.manual(brand);
  const candidate = {
    operationId,
    questionId: 'B1',
    fieldKeys: ['p.name.display'],
    text: 'What is the brand called?',
  };
  await expect(
    db.transaction((tx) => questions.insert(other, [candidate], tx)),
  ).rejects.toMatchObject({
    cause: { code: '23503', constraint: 'follow_up_questions_operation_fk' },
  });
  await db.transaction((tx) => questions.insert(brand, [candidate], tx));
  const [row] = await questions.list(brand);
  if (!row) throw new Error('Missing follow-up row');
  await answers.append(other, {
    questionId: 'B1',
    expectedRevision: 0,
    state: 'answered',
    value: { 'p.name.display': 'Other' },
  });
  await expect(
    db.transaction((tx) =>
      questions.close(
        brand,
        row.id,
        1,
        {
          status: 'answered',
          answerRevision: 1,
        },
        tx,
      ),
    ),
  ).rejects.toMatchObject({
    cause: { code: '23503', constraint: 'follow_up_questions_answer_fk' },
  });
  expect(await questions.list(other)).toEqual([]);
  expect(await questions.list(brand)).toMatchObject([{ status: 'open', revision: 1 }]);
});
