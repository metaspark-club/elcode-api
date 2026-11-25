import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { and, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { z } from 'zod';
import { parseConfig } from '../../src/config/config.js';
import { aiOperationDiagnostics, aiOperations } from '../../src/db/schema/ai-integration.js';
import { ingestionJobs } from '../../src/db/schema/ingestion.js';
import { normalizeQuote } from '../../src/ingestion/evidence.rules.js';
import {
  contractBody,
  ingestionBrand,
  postJson,
  processing,
  uploadDocument,
} from '../ingestion-http.js';
import { cleanSourceObjects, sourceTestStorage } from '../source-storage.js';
import { PipelineHarness, poll } from './harness.js';

// ASCII text keeps PDF byte offsets identical to string offsets.
function textPdf(pages: string[]) {
  const kids = pages.map((_, index) => `${String(4 + index * 2)} 0 R`).join(' ');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${kids}] /Count ${String(pages.length)} >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    ...pages.flatMap((text, index) => {
      const stream = `BT /F1 16 Tf 72 720 Td (${text}) Tj ET\n`;
      return [
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${String(5 + index * 2)} 0 R >>`,
        `<< /Length ${String(stream.length)} >>\nstream\n${stream}endstream`,
      ];
    }),
  ];
  let body = '%PDF-1.4\n';
  const offsets: number[] = [];
  for (const [index, object] of objects.entries()) {
    offsets.push(body.length);
    body += `${String(index + 1)} 0 obj\n${object}\nendobj\n`;
  }
  const xref = body.length;
  const size = String(objects.length + 1);
  body += `xref\n0 ${size}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}`;
  body += `trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${String(xref)}\n%%EOF\n`;
  return Buffer.from(body, 'ascii');
}

const realService = process.env.INGESTION_REAL_E2E === '1' ? it : it.skip;

realService.each(['multi-page PDF', 'DOCX', 'replacement text'] as const)(
  'extracts evidence through the real ingestion service from %s',
  async (sourceKind) => {
    const config = parseConfig(process.env);
    const storage = sourceTestStorage(config);
    const harness = new PipelineHarness();
    // The Jest setup creates a private database and queue prefix for this run.
    const pool = new Pool({ connectionString: config.DATABASE_URL });
    const db = drizzle(pool);
    let brandId: string | undefined;
    try {
      await harness.start({}, {}, config.AI_SERVICE_URL);
      const id = await ingestionBrand(harness, `Real ingestion ${randomUUID()}`);
      brandId = id;
      const sentence = 'Blue Peak accepts returns within 30 days for unopened products.';
      const secondPage = 'Blue Peak offers exchanges for unopened products within 30 days.';
      const isDocx = sourceKind === 'DOCX';
      const content = isDocx
        ? await readFile(new URL('../fixtures/ingestion/return-policy.docx', import.meta.url))
        : textPdf([sentence, secondPage]);
      const { fileId, revisionPath } = await uploadDocument(
        harness,
        id,
        isDocx ? 'return-policy.docx' : 'return-policy.pdf',
        content,
      );
      let expected = sentence;
      if (sourceKind === 'replacement text') {
        expected = 'Blue Peak accepts returns within 45 days for unopened products.';
        const applied = await harness.requestBrand(
          id,
          `${revisionPath}/replacement-text`,
          postJson({ text: expected }),
        );
        await contractBody(applied, 202, 'api-processing-file');
      }
      await harness.startWorker();
      const state = await poll(
        () => processing(harness, id, fileId),
        (file) => file !== undefined && file.state !== 'stored' && file.state !== 'analysing',
        120_000,
        500,
      );
      if (state?.state === 'failed') {
        const [failure] = await db
          .select({
            code: aiOperations.failureCode,
            aiCode: sql<string | null>`${aiOperationDiagnostics.details}->>'code'`,
          })
          .from(ingestionJobs)
          .innerJoin(
            aiOperations,
            and(
              eq(aiOperations.brandId, ingestionJobs.brandId),
              eq(aiOperations.id, ingestionJobs.operationId),
            ),
          )
          .leftJoin(
            aiOperationDiagnostics,
            and(
              eq(aiOperationDiagnostics.brandId, aiOperations.brandId),
              eq(aiOperationDiagnostics.operationId, aiOperations.id),
              eq(aiOperationDiagnostics.kind, 'ai_failed'),
            ),
          )
          .where(
            and(
              eq(ingestionJobs.brandId, id),
              eq(ingestionJobs.fileId, fileId),
              eq(ingestionJobs.revision, 1),
            ),
          );
        throw new Error(
          `Processing stopped at ${state.step ?? 'unknown'}: ${failure?.code ?? 'unknown'} (${failure?.aiCode ?? 'no service code'}).`,
        );
      }
      expect(state).toMatchObject({
        state: 'ready_for_review',
        step: 'extract_evidence',
        error_reason: null,
      });
      expect(state?.text_coverage).toBeGreaterThan(0);
      if (sourceKind === 'multi-page PDF') expect(state?.page_count).toBe(2);
      const response = await harness.requestBrand(id, `${revisionPath}/passages`);
      const { passages } = z
        .object({
          passages: z.array(
            z.object({
              id: z.uuid(),
              text: z.string(),
              location: z.object({
                page: z.number().nullable().optional(),
                page_end: z.number().nullable().optional(),
              }),
            }),
          ),
        })
        .parse(await contractBody(response, 200, 'api-source-passages'));
      expect(passages.map(({ text }) => normalizeQuote(text)).join(' ')).toContain(expected);
      if (sourceKind === 'multi-page PDF') {
        const pageTwoText = passages
          .filter(({ location }) => (location.page_end ?? location.page) === 2)
          .map(({ text }) => normalizeQuote(text))
          .join(' ');
        expect(pageTwoText).toContain(secondPage);
      }
      const { items } = z
        .object({ items: z.array(z.object({ passage_id: z.uuid(), quote: z.string() })) })
        .parse(
          await contractBody(
            await harness.requestBrand(id, `${revisionPath}/evidence`),
            200,
            'api-source-evidence',
          ),
        );
      expect(items.length).toBeGreaterThan(0);
      for (const item of items) {
        const source = passages.find(({ id }) => id === item.passage_id);
        expect(normalizeQuote(source?.text ?? '')).toContain(item.quote);
      }
    } finally {
      try {
        await harness.stop();
        if (brandId) await cleanSourceObjects(storage, config.S3_BUCKET, brandId);
      } finally {
        storage.destroy();
        await pool.end();
      }
    }
  },
  155_000,
);
