import { createHttpApp } from './bootstrap.js';
import { parseConfig } from './config/config.js';

async function main(): Promise<void> {
  const config = parseConfig(process.env);
  const app = await createHttpApp(config);
  await app.listen(config.PORT);
}

void main().catch((error: unknown) => {
  process.stderr.write(
    error instanceof Error && error.message.startsWith('Invalid configuration:')
      ? `${error.message}\n`
      : 'HTTP startup failed\n',
  );
  process.exitCode = 1;
});
