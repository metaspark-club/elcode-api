import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { descriptionFile } from './api-schemas.js';
import { buildOpenApi } from './build-openapi.js';

if (process.argv.length > 2) throw new Error('Usage: pnpm openapi:generate (takes no arguments)');
writeFileSync(descriptionFile, `${JSON.stringify(buildOpenApi(), null, 2)}\n`, 'utf8');
console.log(`Wrote ${fileURLToPath(descriptionFile)}`);
