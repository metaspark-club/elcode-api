import { spawn } from 'node:child_process';

it.each(['migrate', 'seed'])(
  '%s reports a wrong password with its code and no connection URL',
  async (entry) => {
    const url = new URL(process.env.DATABASE_URL ?? '');
    url.password = 'deliberately-incorrect-test-password';
    const databaseUrl = url.href;
    const result = await new Promise<{ code: number | null; output: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [`dist/db/${entry}.js`], {
        env: { ...process.env, DATABASE_URL: databaseUrl },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let output = '';
      child.stdout.on('data', (chunk: Buffer) => {
        output += chunk.toString();
      });
      child.stderr.on('data', (chunk: Buffer) => {
        output += chunk.toString();
      });
      child.on('error', reject);
      child.on('close', (code) => {
        resolve({ code, output });
      });
    });
    expect(result.code).toBe(1);
    expect(result.output).toContain(
      `Database ${entry === 'migrate' ? 'migration' : 'seed'} failed:`,
    );
    expect(result.output).toContain('password authentication failed');
    expect(result.output).toContain('28P01');
    expect(result.output).not.toContain(databaseUrl);
    expect(result.output).not.toContain('deliberately-incorrect-test-password');
    expect(result.output).not.toMatch(/postgres(?:ql)?:\/\//);
  },
);
