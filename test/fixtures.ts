export const validEnv = {
  DATABASE_URL: 'postgresql://elcode:local-only-password@127.0.0.1:5432/elcode',
  REDIS_URL: 'redis://127.0.0.1:6379',
  S3_ENDPOINT: 'http://127.0.0.1:8333',
  S3_BUCKET: 'elcode-local',
  AWS_ACCESS_KEY_ID: 'elcode-local-access',
  AWS_SECRET_ACCESS_KEY: 'elcode-local-secret',
  AWS_REGION: 'us-east-1',
  AI_SERVICE_URL: 'http://127.0.0.1:8000',
  AI_SHARED_SECRET: 'local-only-ai-secret-change-for-hosting',
  LOG_LEVEL: 'info',
};
