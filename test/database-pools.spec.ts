import { createPool, createProbePool } from '../src/db/database.module.js';

it.each([createPool, createProbePool])(
  'logs sanitized idle pool errors through %p',
  async (create) => {
    const url = 'postgresql://user:secret@localhost:55432/database';
    const warnings: string[] = [];
    const pool = create(url, (message) => {
      warnings.push(message);
    });
    try {
      pool.emit(
        'error',
        Object.assign(new Error(`Connection lost: ${url}`), {
          code: '08006',
          detail: 'must not be logged',
        }),
      );
      expect(warnings).toEqual([
        'Postgres pool connection failed: Connection lost: [REDACTED] (code: 08006)',
      ]);
    } finally {
      await pool.end();
    }
  },
);
