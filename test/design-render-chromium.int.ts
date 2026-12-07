import { createServer } from 'node:http';
import {
  ChromiumDesignRenderer,
  launchChromium,
} from '../src/ai-integration/worker/design-renderer.js';
import { designDocument, designPhotoId } from './design-fixtures.js';

const { jest } = import.meta;

it('renders a PNG in Chromium from the page protocol and blocks off-origin requests', async () => {
  const offOriginRequests = jest.fn();
  const outside = createServer((_request, response) => {
    offOriginRequests();
    response.end('outside');
  });
  const app = createServer((request, response) => {
    if (request.url === '/redirect') {
      response.writeHead(302, { location: `${origin(outside)}/redirected` }).end();
    } else if (request.url === '/render/design') {
      response.writeHead(200, { 'content-type': 'text/html' }).end(`
        <!doctype html><body><script>
        (async () => {
          const { document: design, images } = window.__ELCODE_RENDER__;
          const { w, h } = design.canvas;
          const image = await fetch(images['${designPhotoId}'].url);
          if (image.headers.get('content-type') !== 'image/png' || (await image.text()) !== 'asset bytes')
            throw new Error('Asset was not served from storage');
          const blocked = await Promise.allSettled([
            fetch('${origin(outside)}/direct', { mode: 'no-cors' }),
            fetch('/redirect'),
          ]);
          if (blocked.some((result) => result.status !== 'rejected')) throw new Error('Network access escaped');
          const canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          canvas.getContext('2d').fillRect(0, 0, w, h);
          document.body.append(canvas);
          document.body.dataset.renderState = 'ready';
        })().catch((error) => {
          document.body.dataset.renderError = error.message;
          document.body.dataset.renderState = 'failed';
        });
        </script>`);
    } else response.writeHead(404).end();
  });
  await Promise.all([listen(app), listen(outside)]);
  const renderer = new ChromiumDesignRenderer({ RENDER_WEB_URL: origin(app) }, launchChromium, {
    readUpload: () => Promise.resolve({ bytes: Buffer.from('asset bytes') }),
  });
  try {
    const png = await renderer.render(
      designDocument(),
      [
        {
          assetId: designPhotoId,
          mimeType: 'image/png',
          s3Key: 'photo',
          width: null,
          height: null,
        },
      ],
      AbortSignal.timeout(15_000),
    );
    expect(png.toString('ascii', 12, 16)).toBe('IHDR');
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([1080, 1350]);
    expect(offOriginRequests).not.toHaveBeenCalled();
  } finally {
    await renderer.onModuleDestroy();
    await Promise.all([close(app), close(outside)]);
  }
}, 25_000);

function origin(server: ReturnType<typeof createServer>) {
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
  return `http://127.0.0.1:${String(address.port)}`;
}

function listen(server: ReturnType<typeof createServer>) {
  return new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
}

function close(server: ReturnType<typeof createServer>) {
  return new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
}
