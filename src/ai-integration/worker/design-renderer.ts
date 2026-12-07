import { addAbortListener } from 'node:events';
import type { DesignDocument } from '@elcode-org/contracts';
import { Inject, Injectable } from '@nestjs/common';
import type { OnModuleDestroy } from '@nestjs/common';
import { chromium } from 'playwright';
import type { Browser, BrowserContext, Page, Route } from 'playwright';
import { APP_CONFIG } from '../../config/config.js';
import type { AppConfig } from '../../config/config.js';
import type { RenderAsset } from '../../designs/design-asset-resolver.js';
import { SourceStorageProvider } from '../../sources/source-storage.provider.js';

const ASSET_ORIGIN = 'https://assets.render.invalid';
export const DESIGN_RENDERER = Symbol('DESIGN_RENDERER');
export const RENDER_BROWSER = Symbol('RENDER_BROWSER');

// Used only inside functions serialized by Playwright and executed in Chromium.
declare const window: {
  top: unknown;
  location: { origin: string };
  document: { body?: { dataset: Record<string, string | undefined> } };
};

type RenderOutcome = { state: 'ready' } | { state: 'failed'; error: string | undefined };
export interface RenderPage extends Pick<Page, 'route' | 'addInitScript' | 'screenshot'> {
  goto(...args: Parameters<Page['goto']>): Promise<{ ok(): boolean } | null>;
  waitForFunction(
    predicate: () => RenderOutcome | null,
    arg: undefined,
    options: { timeout: number },
  ): Promise<{ jsonValue(): Promise<RenderOutcome | null> }>;
}
interface RenderContext extends Pick<BrowserContext, 'route' | 'routeWebSocket' | 'close'> {
  newPage(): Promise<RenderPage>;
}
interface RenderBrowser extends Pick<Browser, 'isConnected' | 'close'> {
  newContext(options: NonNullable<Parameters<Browser['newContext']>[0]>): Promise<RenderContext>;
}
export type BrowserPort = () => Promise<RenderBrowser>;
export const launchChromium: BrowserPort = () =>
  chromium.launch({ channel: 'chromium', timeout: 15_000 });

export interface DesignRenderer {
  render(document: DesignDocument, assets: RenderAsset[], signal: AbortSignal): Promise<Buffer>;
}

/** A bounded message suitable for the version API. Other errors can contain private details. */
export class RenderError extends Error {}

function renderPayload(document: DesignDocument, assets: RenderAsset[]) {
  const byId = new Map(assets.map((asset) => [asset.assetId, asset]));
  const images: Record<string, { url: string; width?: number; height?: number }> = {};
  const fonts: Record<string, string> = {};
  const assetUrl = (id: string) => `${ASSET_ORIGIN}/${id}`;
  for (const layer of document.layers) {
    if (layer.type === 'text' && layer.props.font_asset_id)
      fonts[layer.props.font_asset_id] = assetUrl(layer.props.font_asset_id);
    if (layer.type !== 'image') continue;
    for (const id of [layer.props.asset_id, layer.props.mask_asset_id]) {
      if (!id) continue;
      const asset = byId.get(id);
      images[id] = {
        url: assetUrl(id),
        ...(asset?.width != null ? { width: asset.width } : {}),
        ...(asset?.height != null ? { height: asset.height } : {}),
      };
    }
  }
  return { document, images, fonts };
}

@Injectable()
export class ChromiumDesignRenderer implements DesignRenderer, OnModuleDestroy {
  private browser?: RenderBrowser;
  private launching?: Promise<RenderBrowser>;

  constructor(
    @Inject(APP_CONFIG) private readonly config: Pick<AppConfig, 'RENDER_WEB_URL'>,
    @Inject(RENDER_BROWSER) private readonly launch: BrowserPort,
    @Inject(SourceStorageProvider)
    private readonly storage: Pick<SourceStorageProvider, 'readUpload'>,
  ) {}

  async render(document: DesignDocument, assets: RenderAsset[], signal: AbortSignal) {
    const base = this.config.RENDER_WEB_URL;
    if (!base) throw new RenderError('RENDER_WEB_URL is not configured.');
    const origin = new URL(base).origin;
    const { w: width, h: height } = document.canvas;
    const browser = await this.getBrowser();
    signal.throwIfAborted();
    const context = await browser.newContext({
      viewport: { width, height },
      deviceScaleFactor: 1,
      serviceWorkers: 'block',
    });
    let closing: Promise<void> | undefined;
    const close = () => (closing ??= context.close().catch(() => undefined));
    const listener = addAbortListener(signal, () => void close());
    try {
      signal.throwIfAborted();
      // The context fallback also blocks the first request from any popup.
      await context.route('**/*', (route) => route.abort());
      await context.routeWebSocket('**/*', (socket) => socket.close());
      const page = await context.newPage();
      const byUrl = new Map(assets.map((asset) => [`${ASSET_ORIGIN}/${asset.assetId}`, asset]));
      const failedAssets = new Set<string>();
      await page.route('**/*', async (route) => {
        const request = route.request();
        const asset = byUrl.get(request.url());
        try {
          if (asset && request.method() === 'GET') {
            const object = await this.storage.readUpload(asset.s3Key, signal);
            if ('bytes' in object) {
              await route.fulfill({
                body: object.bytes,
                contentType: asset.mimeType,
                headers: { 'access-control-allow-origin': '*' },
              });
              return;
            }
            failedAssets.add(asset.assetId);
          } else if (new URL(request.url()).origin === origin) {
            await serveWebRequest(route);
            return;
          }
          await route.abort();
        } catch {
          if (asset) failedAssets.add(asset.assetId);
          await route.abort().catch(() => undefined);
        }
      });
      await page.addInitScript(
        ({ origin, payload }) => {
          if (window.top === window && window.location.origin === origin)
            Object.assign(window, { __ELCODE_RENDER__: payload });
        },
        { origin, payload: renderPayload(document, assets) },
      );
      const response = await page.goto(`${base.replace(/\/+$/, '')}/render/design`, {
        waitUntil: 'domcontentloaded',
        timeout: 0,
      });
      if (!response?.ok()) throw new RenderError('The render page could not be loaded.');
      const outcome = await page.waitForFunction(
        () => {
          const state = window.document.body?.dataset.renderState;
          if (state === 'ready') return { state };
          if (state === 'failed')
            return { state, error: window.document.body?.dataset.renderError };
          return null;
        },
        undefined,
        { timeout: 0 },
      );
      const result = await outcome.jsonValue();
      if (result?.state === 'failed') {
        const message = result.error?.replaceAll('\0', ' ').trim().slice(0, 500);
        throw new RenderError(
          message ? Buffer.from(message).toString('utf8') : 'The render page reported a failure.',
        );
      }
      if (failedAssets.size)
        throw new RenderError('A design asset could not be read from storage.');
      return await page.screenshot({ type: 'png', timeout: 0 });
    } finally {
      listener[Symbol.dispose]();
      await close();
    }
  }

  async onModuleDestroy() {
    await this.launching?.catch(() => undefined);
    await this.browser?.close();
  }

  private getBrowser() {
    if (this.browser?.isConnected()) return this.browser;
    return (this.launching ??= this.launch()
      .then((browser) => (this.browser = browser))
      .finally(() => {
        this.launching = undefined;
      }));
  }
}

async function serveWebRequest(route: Route) {
  // Playwright intercepts only the first request in a redirect chain.
  const response = await route.fetch({ maxRedirects: 0, timeout: 15_000 });
  try {
    if (response.status() >= 300 && response.status() < 400) await route.abort();
    else await route.fulfill({ response });
  } finally {
    await response.dispose();
  }
}
