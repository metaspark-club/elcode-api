import config from './jest.config.js';
export default {
  ...config,
  testMatch: ['<rootDir>/test/**/*.int.ts'],
  globalSetup: '<rootDir>/test/integration.setup.ts',
  globalTeardown: '<rootDir>/test/integration.teardown.ts',
};
