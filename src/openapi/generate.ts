import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { buildOpenApi } from './build-openapi.js';

const output = process.argv[2];
if (!output) throw new Error('Usage: pnpm openapi:generate <out-path>');
const path = resolve(output);
mkdirSync(dirname(path), { recursive: true });
writeFileSync(
  path,
  `${JSON.stringify(buildOpenApi(), null, 2)}
`,
  'utf8',
);
