import { ChromiumDesignRenderer } from '../src/ai-integration/worker/design-renderer.js';
import type { BrowserPort, RenderPage } from '../src/ai-integration/worker/design-renderer.js';
import { designBackground, designDocument, designPhotoId, designText } from './design-fixtures.js';

const { jest } = import.meta;
const web = 'https://render.example.com';
const png = Buffer.from('screenshot');

function mock<T extends (...args: never[]) => unknown>() {
  return jest.fn<ReturnType<T>, Parameters<T>>();
}

function browserFixture() {
  const dispose = () => Promise.resolve();
  const disposable = { dispose, [Symbol.asyncDispose]: dispose };
  const page = {
    route: mock<RenderPage['route']>().mockResolvedValue(disposable),
    addInitScript: mock<RenderPage['addInitScript']>().mockResolvedValue(disposable),
    goto: mock<RenderPage['goto']>().mockResolvedValue({ ok: () => true }),
    waitForFunction: mock<RenderPage['waitForFunction']>().mockResolvedValue({
      jsonValue: () => Promise.resolve({ state: 'ready' }),
    }),
    screenshot: mock<RenderPage['screenshot']>().mockResolvedValue(png),
  };
  const context = {
    route: mock<RenderPage['route']>().mockResolvedValue(disposable),
    routeWebSocket: () => Promise.resolve(),
    close: mock<() => Promise<void>>().mockResolvedValue(undefined),
    newPage: () => Promise.resolve(page),
  };
  const browser = {
    isConnected: () => true,
    close: mock<() => Promise<void>>().mockResolvedValue(undefined),
    newContext: mock<Awaited<ReturnType<BrowserPort>>['newContext']>().mockResolvedValue(context),
  };
  const launch = mock<BrowserPort>().mockResolvedValue(browser);
  const storage = { readUpload: () => Promise.resolve({ bytes: Buffer.alloc(0) }) };
  return { launch, browser, context, page, storage };
}

it('injects the document and asset URLs, isolates each render and reuses Chromium', async () => {
  const { launch, browser, context, page, storage } = browserFixture();
  const renderer = new ChromiumDesignRenderer({ RENDER_WEB_URL: `${web}/` }, launch, storage);
  const font = 'asset_custom_font';
  const mask = 'asset_mask';
  const background = designBackground(designPhotoId);
  const text = designText();
  const document = designDocument(undefined, [
    { ...background, props: { ...background.props, mask_asset_id: mask } },
    { ...text, props: { ...text.props, font_asset_id: font } },
  ]);
  const assets = [
    { assetId: designPhotoId, s3Key: 'image', mimeType: 'image/png', width: 2, height: 3 },
    { assetId: mask, s3Key: 'mask', mimeType: 'image/png', width: null, height: null },
    { assetId: font, s3Key: 'font', mimeType: 'font/woff2', width: null, height: null },
  ];
  const signal = new AbortController().signal;
  await expect(renderer.render(document, assets, signal)).resolves.toBe(png);
  await expect(renderer.render(document, assets, signal)).resolves.toBe(png);
  expect(launch).toHaveBeenCalledTimes(1);
  expect(browser.newContext).toHaveBeenCalledTimes(2);
  expect(browser.newContext).toHaveBeenCalledWith({
    viewport: { width: 1080, height: 1350 },
    deviceScaleFactor: 1,
    serviceWorkers: 'block',
  });
  expect(page.addInitScript).toHaveBeenCalledWith(expect.any(Function), {
    origin: web,
    payload: {
      document,
      images: {
        [designPhotoId]: {
          url: `https://assets.render.invalid/${designPhotoId}`,
          width: 2,
          height: 3,
        },
        [mask]: { url: `https://assets.render.invalid/${mask}` },
      },
      fonts: { [font]: `https://assets.render.invalid/${font}` },
    },
  });
  expect(page.goto).toHaveBeenCalledWith(`${web}/render/design`, expect.any(Object));
  expect(context.close).toHaveBeenCalledTimes(2);
  await renderer.onModuleDestroy();
  expect(browser.close).toHaveBeenCalledTimes(1);
});

it('returns the page failure reason and closes the context before taking a screenshot', async () => {
  const { launch, context, page, storage } = browserFixture();
  page.waitForFunction.mockResolvedValue({
    jsonValue: () => Promise.resolve({ state: 'failed', error: 'Missing layout' }),
  });
  const renderer = new ChromiumDesignRenderer({ RENDER_WEB_URL: web }, launch, storage);
  await expect(renderer.render(designDocument(), [], new AbortController().signal)).rejects.toThrow(
    'Missing layout',
  );
  expect(page.screenshot).not.toHaveBeenCalled();
  expect(context.close).toHaveBeenCalledTimes(1);
});

it('fails clearly when the render web URL is unset, without launching Chromium', async () => {
  const { launch, storage } = browserFixture();
  const renderer = new ChromiumDesignRenderer({}, launch, storage);
  await expect(renderer.render(designDocument(), [], new AbortController().signal)).rejects.toThrow(
    'RENDER_WEB_URL is not configured.',
  );
  expect(launch).not.toHaveBeenCalled();
});

it('closes the render context when an active render is cancelled', async () => {
  const { launch, context, page, storage } = browserFixture();
  const controller = new AbortController();
  let rejectPending: ((error: Error) => void) | undefined;
  const pending = new Promise<never>((_, reject) => {
    rejectPending = reject;
  });
  page.waitForFunction.mockImplementation(() => {
    controller.abort();
    return pending;
  });
  context.close.mockImplementation(() => {
    rejectPending?.(new Error('Context closed'));
    return Promise.resolve();
  });
  const renderer = new ChromiumDesignRenderer({ RENDER_WEB_URL: web }, launch, storage);
  await expect(renderer.render(designDocument(), [], controller.signal)).rejects.toThrow(
    'Context closed',
  );
  expect(context.close).toHaveBeenCalledTimes(1);
  expect(page.screenshot).not.toHaveBeenCalled();
});
