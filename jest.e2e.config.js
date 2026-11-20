import config from './jest.integration.config.js';

export default {
  ...config,
  testMatch: ['<rootDir>/test/e2e/**/*.e2e.ts'],
  testTimeout: 30_000,
};
