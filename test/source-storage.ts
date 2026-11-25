import { DeleteObjectCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import type { AppConfig } from '../src/config/config.js';

export function sourceTestStorage(config: AppConfig) {
  return new S3Client({
    region: config.AWS_REGION,
    endpoint: config.S3_ENDPOINT,
    forcePathStyle: true,
    credentials: {
      accessKeyId: config.AWS_ACCESS_KEY_ID,
      secretAccessKey: config.AWS_SECRET_ACCESS_KEY,
    },
  });
}

export async function cleanSourceObjects(client: S3Client, bucket: string, brandId: string) {
  const { Contents } = await client.send(
    new ListObjectsV2Command({
      Bucket: bucket,
      Prefix: `brands/${brandId}/files/`,
    }),
  );
  await Promise.all(
    (Contents ?? []).map(({ Key }) =>
      client.send(new DeleteObjectCommand({ Bucket: bucket, Key })),
    ),
  );
}
