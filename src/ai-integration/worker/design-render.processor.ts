import { createHash } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG } from '../../config/config.js';
import type { AppConfig } from '../../config/config.js';
import { SourceFileDesignAssetResolver } from '../../designs/design-asset-resolver.js';
import type { DesignVersion } from '../../designs/designs.repository.js';
import { validateDesignDocument } from '../../designs/design-document.rules.js';
import {
  DesignRendersRepository,
  RENDER_TIMEOUT_MS,
} from '../../designs/design-renders.repository.js';
import type { DesignRenderJob } from '../../designs/design-renders.repository.js';
import { SourceStorageProvider } from '../../sources/source-storage.provider.js';
import { DESIGN_RENDERER, RenderError } from './design-renderer.js';
import type { DesignRenderer } from './design-renderer.js';

const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function verifyPng(bytes: Buffer, width: number, height: number) {
  if (
    bytes.length < 33 ||
    !bytes.subarray(0, 8).equals(pngSignature) ||
    bytes.readUInt32BE(8) !== 13 ||
    bytes.toString('ascii', 12, 16) !== 'IHDR' ||
    bytes.readUInt32BE(16) !== width ||
    bytes.readUInt32BE(20) !== height
  )
    throw new RenderError('The PNG dimensions do not match the design canvas.');
}

@Injectable()
export class DesignRenderProcessor {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly renders: DesignRendersRepository,
    private readonly assets: SourceFileDesignAssetResolver,
    @Inject(DESIGN_RENDERER) private readonly renderer: DesignRenderer,
    private readonly storage: SourceStorageProvider,
  ) {}

  async run(job: DesignRenderJob) {
    const version = await this.renders.claim(job);
    if (!version) return;
    const signal = AbortSignal.timeout(RENDER_TIMEOUT_MS);
    let listener: ReturnType<typeof addAbortListener> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      listener = addAbortListener(signal, () => {
        reject(new Error('Render timed out'));
      });
    });
    let result: Parameters<DesignRendersRepository['finish']>[1];
    try {
      result = await Promise.race([this.render(version, signal), timeout]);
    } catch (error) {
      const failure = signal.aborted
        ? 'The render timed out after 60 seconds.'
        : error instanceof RenderError
          ? error.message
          : 'Could not render the design. Check the worker, Chromium and render page.';
      result = { failure };
    } finally {
      listener?.[Symbol.dispose]();
    }
    await this.renders.finish(job, result);
  }

  private async render(version: DesignVersion, signal: AbortSignal) {
    if (!this.config.RENDER_WEB_URL) throw new RenderError('RENDER_WEB_URL is not configured.');
    const { brandId, postId, number } = version;
    const { document, assetIds } = validateDesignDocument(version.document, postId);
    const assets = await this.assets.assetsForRender(brandId, assetIds);
    signal.throwIfAborted();
    if (assets.length !== assetIds.length)
      throw new RenderError('A design asset is unavailable or no longer eligible for posts.');
    const bytes = await this.renderer.render(document, assets, signal);
    signal.throwIfAborted();
    const { w: width, h: height } = document.canvas;
    verifyPng(bytes, width, height);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const s3Key = `renders/${brandId}/${postId}/${String(number)}-${sha256}.png`;
    await this.storage.store(s3Key, bytes, 'image/png', signal);
    return { s3Key, width, height, sha256 };
  }
}
