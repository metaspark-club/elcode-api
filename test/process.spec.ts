import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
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
      env: { ...process.env, ...validEnv },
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
          if (output.includes('Worker started')) resolve();
          if (windows && output.includes('Worker stopped') && child.connected) child.disconnect();
        });
        child.stderr?.on('data', (chunk: Buffer) => {
          output += chunk.toString();
        });
      });
      if (windows) child.send(signal);
      else child.kill(signal);
      const result = await exited;
      expect(result).toEqual({ code: 0, signal: null });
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
