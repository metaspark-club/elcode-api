import process from 'node:process';
import { setTimeout } from 'node:timers/promises';
import { CreateBucketCommand, HeadBucketCommand, S3Client } from '@aws-sdk/client-s3';

// Infrastructure initialization only. The application never creates a bucket.
const client = new S3Client({
  endpoint: process.env.S3_ENDPOINT,
  region: process.env.AWS_REGION,
  forcePathStyle: true,
  maxAttempts: 1,
});

try {
  let initialized = false;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      try {
        await client.send(new HeadBucketCommand({ Bucket: process.env.S3_BUCKET }), {
          abortSignal: AbortSignal.timeout(1500),
        });
      } catch {
        await client.send(new CreateBucketCommand({ Bucket: process.env.S3_BUCKET }), {
          abortSignal: AbortSignal.timeout(1500),
        });
      }
      await client.send(new HeadBucketCommand({ Bucket: process.env.S3_BUCKET }), {
        abortSignal: AbortSignal.timeout(1500),
      });
      initialized = true;
      break;
    } catch {
      await setTimeout(1000);
    }
  }
  if (!initialized) throw new Error('S3 bucket initialization failed');
  process.stdout.write('Local S3 bucket is ready\n');
} finally {
  client.destroy();
}
