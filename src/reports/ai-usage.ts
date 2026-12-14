// pnpm report:ai-usage: the duration and reported cost of a brand's AI operations (D-49).
// Read-only. Never prints prompts, inputs, outputs or configuration.
import { parseArgs } from 'node:util';
import { drizzle } from 'drizzle-orm/node-postgres';
import { z } from 'zod';
import { OperationUsageRepository } from '../ai-integration/operation-usage.repository.js';
import type { UsageRow } from '../ai-integration/operation-usage.rules.js';
import { parseConfig } from '../config/config.js';
import { createPool } from '../db/database.module.js';
import { formatDatabaseError } from '../db/database-error.js';
import { buildUsageReport, formatUsageReport } from './ai-usage-report.js';
import { AiUsageReportRepository } from './ai-usage-report.repository.js';

const usage = `Usage: pnpm report:ai-usage --brand <id or slug> [--post <id>] [--from <date>] [--to <date>] [--operations] [--json]

  --brand       the brand, by ID or slug (required)
  --post        only the operations run for this post
  --from, --to  operations created from this time (inclusive) to this time (exclusive), ISO 8601
  --operations  list every operation, not only the totals
  --json        print the whole report as JSON`;

const date = z.iso
  .datetime({ offset: true })
  .or(z.iso.date())
  .transform((value) => new Date(value));
const options = z.object({
  brand: z.string().min(1).max(200),
  post: z.uuid().optional(),
  from: date.optional(),
  to: date.optional(),
  operations: z.boolean().default(false),
  json: z.boolean().default(false),
});

function readOptions() {
  try {
    const { values } = parseArgs({
      options: {
        brand: { type: 'string' },
        post: { type: 'string' },
        from: { type: 'string' },
        to: { type: 'string' },
        operations: { type: 'boolean' },
        json: { type: 'boolean' },
      },
      strict: true,
    });
    const parsed = options.safeParse(values);
    if (parsed.success) return parsed.data;
  } catch {
    // Unknown flags fall through to the usage text.
  }
  process.stderr.write(`${usage}\n`);
  process.exit(2);
}

const chosen = readOptions();
const config = parseConfig(process.env);
const pool = createPool(config.DATABASE_URL, (message) => process.stderr.write(`${message}\n`));
try {
  const db = drizzle(pool);
  const reports = new AiUsageReportRepository(db);
  const brand = await reports.findBrand(chosen.brand);
  if (!brand) {
    process.stderr.write('Brand not found\n');
    process.exitCode = 1;
  } else {
    const operations = await reports.listOperations(brand.id, {
      postId: chosen.post,
      from: chosen.from,
      to: chosen.to,
    });
    const rows = await new OperationUsageRepository(db).listForOperations(
      brand.id,
      operations.map(({ operation }) => operation.id),
    );
    const byOperation = new Map<string, UsageRow[]>();
    for (const row of rows)
      byOperation.set(row.operationId, [...(byOperation.get(row.operationId) ?? []), row]);
    const report = buildUsageReport(operations, byOperation);
    process.stdout.write(
      chosen.json
        ? `${JSON.stringify({ brand, ...report }, null, 2)}\n`
        : `${brand.name} (${brand.slug})\n\n${formatUsageReport(report, { operations: chosen.operations })}`,
    );
  }
} catch (error) {
  process.stderr.write(
    `AI usage report failed: ${formatDatabaseError(error, config.DATABASE_URL)}\n`,
  );
  process.exitCode = 1;
} finally {
  await pool.end();
}
