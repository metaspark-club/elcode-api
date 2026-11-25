import { Ajv2020 } from 'ajv/dist/2020.js';
import { schemaNames, schemas } from '@elcode-org/contracts';
import { apiSchema, apiSchemaNames } from '../src/openapi/api-schemas.js';
import type { ApiSchemaName } from '../src/openapi/api-schemas.js';

/** RFC 3339 date-time, the same check as the contracts package (not exported there). */
function isDateTime(value: string): boolean {
  const match =
    /^(\d{4})-(\d{2})-(\d{2})[tT](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:[zZ]|([+-])(\d{2}):(\d{2}))$/.exec(
      value,
    );
  if (!match) return false;
  const [, y, m, d, h, min, s, sign, oh, om] = match;
  const year = Number(y),
    month = Number(m),
    day = Number(d);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (month < 1 || month > 12 || day < 1 || day > (days[month - 1] ?? 0)) return false;
  const hour = Number(h),
    minute = Number(min),
    second = Number(s);
  const offsetHour = Number(oh ?? 0),
    offsetMinute = Number(om ?? 0);
  if (hour > 23 || minute > 59 || offsetHour > 23 || offsetMinute > 59) return false;
  if (second < 60) return true;
  // RFC 3339 allows a leap second at 23:59 UTC (including a local offset).
  const offset = (offsetHour * 60 + offsetMinute) * (sign === '-' ? -1 : 1);
  return second === 60 && (hour * 60 + minute - offset + 1440) % 1440 === 1439;
}

// Same settings as the contracts package: strict, stop at the first problem.
const ajv = new Ajv2020({ strict: true });
ajv.addFormat('date-time', isDateTime);
ajv.addFormat('date', (value: string) => isDateTime(`${value}T00:00:00Z`));
ajv.addVocabulary(['x-schema-version']);
// AI schemas from the installed package; its deprecated api-* copies are replaced by ours (D-28).
for (const name of schemaNames) {
  if (!name.startsWith('api-')) ajv.addSchema({ ...schemas[name] }, `${name}.json`);
}
for (const name of apiSchemaNames) ajv.addSchema({ ...apiSchema(name) }, `${name}.json`);

/** Validates data against one of the API's response schemas; returns the problems found. */
export function apiSchemaErrors(name: ApiSchemaName, data: unknown): string[] {
  const validate = ajv.getSchema(`${name}.json`);
  if (!validate) throw new Error(`Unknown schema: ${name}`);
  if (validate(data)) return [];
  return (validate.errors ?? []).map(
    (error) => `${error.instancePath || '/'} ${error.message ?? 'is invalid'}`,
  );
}
