import { createMockAiApp } from './bootstrap.js';
import { parseMockAiConfig } from './config.js';
import { MOCK_LOGGER } from './mock-ai.module.js';
import type { Logger } from 'pino';

async function main(): Promise<void> {
  const config = parseMockAiConfig(process.env);
  const app = await createMockAiApp(config);
  await app.listen(config.MOCK_AI_PORT, '0.0.0.0');
  app.get<Logger>(MOCK_LOGGER).info({ port: config.MOCK_AI_PORT }, 'Mock AI started');
}

void main().catch((error: unknown) => {
  process.stderr.write(
    error instanceof Error && error.message.startsWith('Invalid configuration:')
      ? `${error.message}\n`
      : 'Mock AI startup failed\n',
  );
  process.exitCode = 1;
});
