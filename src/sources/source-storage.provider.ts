import { Buffer } from 'node:buffer';
import { addAbortSignal, Readable } from 'node:stream';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Inject, Injectable } from '@nestjs/common';
import type { OnModuleDestroy } from '@nestjs/common';
import { APP_CONFIG } from '../config/config.js';
import type { AppConfig } from '../config/config.js';
import { LINK_EXPIRY_SECONDS, MAX_FILE_BYTES } from './sources.rules.js';

const storageTimeoutMs = 15_000;

@Injectable()
export class SourceStorageProvider implements OnModuleDestroy {
  private readonly client: S3Client;

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {
    this.client = new S3Client({
      region: config.AWS_REGION,
      endpoint: config.S3_ENDPOINT,
      forcePathStyle: Boolean(config.S3_ENDPOINT),
      credentials: {
        accessKeyId: config.AWS_ACCESS_KEY_ID,
        secretAccessKey: config.AWS_SECRET_ACCESS_KEY,
      },
      requestChecksumCalculation: 'WHEN_REQUIRED',
      maxAttempts: 1,
      requestHandler: { connectionTimeout: 1000, requestTimeout: storageTimeoutMs },
    });
  }

  uploadUrl(key: string): Promise<string> {
    return getSignedUrl(this.client, new PutObjectCommand(this.object(key)), {
      expiresIn: LINK_EXPIRY_SECONDS,
    });
  }

  downloadUrl(key: string, mime: string, expiresIn = LINK_EXPIRY_SECONDS, fileName?: string) {
    const disposition = fileName
      ? `attachment; filename="${fileName.replace(/[^a-zA-Z0-9._-]/g, '_')}"`
      : 'attachment';
    return this.signedGetUrl(key, mime, disposition, expiresIn);
  }

  previewUrl(key: string, mime: string) {
    return this.signedGetUrl(key, mime, 'inline', LINK_EXPIRY_SECONDS);
  }

  private signedGetUrl(key: string, mime: string, disposition: string, expiresIn: number) {
    return getSignedUrl(
      this.client,
      new GetObjectCommand({
        ...this.object(key),
        ResponseContentDisposition: disposition,
        ResponseContentType: mime,
      }),
      { expiresIn },
    );
  }

  async readUpload(
    key: string,
    deadline?: AbortSignal,
  ): Promise<{ bytes: Buffer } | { error: 'missing' | 'limit' }> {
    const timeout = AbortSignal.timeout(storageTimeoutMs);
    const signal = deadline ? AbortSignal.any([deadline, timeout]) : timeout;
    try {
      const { Body, ContentLength } = await this.client.send(
        new GetObjectCommand(this.object(key)),
        { abortSignal: signal },
      );
      if (!(Body instanceof Readable)) throw new Error('S3 returned no Node.js response stream');
      try {
        if (ContentLength !== undefined && ContentLength > MAX_FILE_BYTES)
          return { error: 'limit' };
        let length = 0;
        const chunks: Buffer[] = [];
        for await (const chunk of addAbortSignal(signal, Body)) {
          if (!Buffer.isBuffer(chunk)) throw new Error('S3 returned a non-buffer response chunk');
          length += chunk.length;
          if (length > MAX_FILE_BYTES) return { error: 'limit' };
          chunks.push(chunk);
        }
        return { bytes: Buffer.concat(chunks, length) };
      } finally {
        Body.destroy();
      }
    } catch (error) {
      if (error instanceof S3ServiceException && error.name === 'NoSuchKey')
        return { error: 'missing' };
      throw error;
    }
  }

  async store(key: string, bytes: Buffer, mime: string, deadline?: AbortSignal): Promise<void> {
    const timeout = AbortSignal.timeout(storageTimeoutMs);
    await this.client.send(
      new PutObjectCommand({
        ...this.object(key),
        Body: bytes,
        ContentType: mime,
        ContentDisposition: 'attachment',
      }),
      { abortSignal: deadline ? AbortSignal.any([deadline, timeout]) : timeout },
    );
  }

  async remove(key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand(this.object(key)), {
      abortSignal: AbortSignal.timeout(storageTimeoutMs),
    });
  }

  onModuleDestroy(): void {
    this.client.destroy();
  }

  private object(key: string) {
    return { Bucket: this.config.S3_BUCKET, Key: key };
  }
}
