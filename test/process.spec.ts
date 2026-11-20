import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { validEnv } from './fixtures.js';

function exitOf(child: ChildProcess): Promise<{ code: number | null; signal: string | null }> {
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      resolve({ code, signal });
    });
  });
}

describe('entry point lifecycle', () => {
  // Keep the ports owned by this test and reject connections without running any services.
  const unavailable = createServer((socket) => socket.resetAndDestroy());
  let dependencyPort: string;

  beforeAll(async () => {
    await new Promise<void>((resolve, reject) => {
      unavailable.once('error', reject);
      unavailable.listen(0, '127.0.0.1', resolve);
    });
    const address = unavailable.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP test address');
    dependencyPort = String(address.port);
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      unavailable.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  });

  it.each(['main', 'worker'])(
    '%s exits non-zero and names all invalid config without values',
    async (entry) => {
      const child = spawn(process.execPath, [`dist/${entry}.js`], {
        env: {
          ...process.env,
          ...validEnv,
          DATABASE_URL: 'invalid-secret-url',
          AI_SHARED_SECRET: '',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let output = '';
      child.stdout.on('data', (chunk: Buffer) => {
        output += chunk.toString();
      });
      child.stderr.on('data', (chunk: Buffer) => {
        output += chunk.toString();
      });
      const result = await exitOf(child);
      expect(result.code).toBe(1);
      expect(output.trim()).toBe('Invalid configuration: AI_SHARED_SECRET, DATABASE_URL');
      expect(output).not.toContain('invalid-secret-url');
    },
  );

  it.each(['SIGTERM', 'SIGINT'] as const)('worker stops cleanly on %s', async (signal) => {
    // Windows does not deliver POSIX signals to children. Inject the process event
    // there; Linux CI additionally exercises actual OS signal delivery.
    const windows = process.platform === 'win32';
    const args = windows
      ? [
          '--input-type=module',
          '-e',
          "process.on('message', signal => process.emit(signal)); await import('./dist/worker.js');",
        ]
      : ['dist/worker.js'];
    const child = spawn(process.execPath, args, {
      env: {
        ...process.env,
        ...validEnv,
        DATABASE_URL: `postgresql://elcode@127.0.0.1:${dependencyPort}/elcode`,
        REDIS_URL: `redis://127.0.0.1:${dependencyPort}`,
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    let output = '';
    const exited = exitOf(child);
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
    }, 4000);
    try {
      await new Promise<void>((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', () => {
          reject(new Error(`Worker exited before startup: ${output}`));
        });
        child.stdout?.on('data', (chunk: Buffer) => {
          output += chunk.toString();
          if (output.includes('Operation queue could not connect to Redis')) resolve();
          if (windows && output.includes('Worker stopped') && child.connected) child.disconnect();
        });
        child.stderr?.on('data', (chunk: Buffer) => {
          output += chunk.toString();
        });
      });
      if (windows) child.send(signal);
      else child.kill(signal);
      const result = await exited;
      expect({ ...result, logsOnFailure: result.code === 0 ? undefined : output }).toEqual({
        code: 0,
        signal: null,
        logsOnFailure: undefined,
      });
      expect(output.match(/Operation queue could not connect to Redis/g)).toHaveLength(1);
      expect(output).not.toContain('Worker started');
      expect(output).not.toContain('Outbox dispatch failed');
      expect(output).not.toContain('Outbox dispatch batch failed');
      expect(output).toContain('Worker stopped');
      for (const line of output.trim().split('\n'))
        expect(() => {
          JSON.parse(line);
        }).not.toThrow();
      expect(output).not.toContain(validEnv.AI_SHARED_SECRET);
    } finally {
      clearTimeout(timer);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
  });
});
