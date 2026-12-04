
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPlaybackHandler, sendMedia } from '../server/playback.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const mediaRoot = resolve(root, '.media');
const port = Number(process.env.PORT ?? 4173);
const authority = '127.0.0.1:' + port;
const origin = 'http://' + authority;
let assets;
try {
  assets = JSON.parse(await readFile(resolve(mediaRoot, 'catalog.json'), 'utf8'));
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
  console.error('Demo media is missing. Run npm run demo:media first.');
  process.exit(1);
}
const viewers = new Map();

function authenticate(req) {
  const token = /(?:^|;\s*)tarsier_demo=([a-zA-Z0-9_-]+)(?:;|$)/.exec(req.headers.cookie ?? '')?.[1];
  const viewer = viewers.get(token);
  return viewer && viewer.expiresAt > Date.now() ? viewer : null;
}

function newViewer(res) {
  for (const [id, viewer] of viewers) {
    if (viewer.expiresAt <= Date.now()) viewers.delete(id);
  }
  const id = randomUUID();
  viewers.set(id, { id, unlocked: false, expiresAt: Date.now() + 8 * 60 * 60 * 1000 });
  res.setHeader('Set-Cookie', 'tarsier_demo=' + id + '; Path=/; Max-Age=28800; HttpOnly; SameSite=Lax');
}

const playback = createPlaybackHandler({
  origin, mediaRoot, assets, signingKey: randomBytes(32), secureCookies: false, authenticate,
  getAccess: (user, assetId) => assetId === 'demo' ? (user.unlocked ? 'full' : 'preview') : null,
  onEvent: event => console.log('[playback]', JSON.stringify(event)),
  onError: error => console.error('[playback_service_error]', error.code ?? error.message),
});

const files = new Map([
  ['/', ['web/index.html', 'text/html']],
  ['/player.mjs', ['web/player.mjs', 'text/javascript']],
  ['/demo.mjs', ['web/demo.mjs', 'text/javascript']],
  ['/style.css', ['web/style.css', 'text/css']],
  ['/vendor/hls.js', ['node_modules/hls.js/dist/hls.min.js', 'text/javascript']],
  ['/vendor/plyr.js', ['node_modules/plyr/dist/plyr.min.js', 'text/javascript']],
  ['/vendor/plyr.css', ['node_modules/plyr/dist/plyr.css', 'text/css']],
  ['/vendor/plyr.svg', ['node_modules/plyr/dist/plyr.svg', 'image/svg+xml']],
  ['/demo/preroll.mp4', ['.media/demo/preroll.mp4', 'video/mp4']],
  ['/blank.mp4', ['.media/demo/blank.mp4', 'video/mp4']],
]);

createServer(async (req, res) => {
  try {
    if (req.headers.host !== authority) {
      res.writeHead(403).end();
      return;
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy',
      "default-src 'self'; style-src 'self' 'unsafe-inline'; worker-src 'self' blob:; media-src 'self' blob:; img-src 'self' data:; frame-ancestors 'none'");
    if (await playback(req, res)) return;
    const path = new URL(req.url, origin).pathname;
    if (path === '/demo/unlock' || path === '/demo/reset') {
      const viewer = authenticate(req);
      if (req.method !== 'POST' || req.headers.origin !== origin || !viewer) {
        res.writeHead(403).end();
        return;
      }
      viewer.unlocked = path === '/demo/unlock';
      res.writeHead(204, { 'Cache-Control': 'no-store' }).end();
      return;
    }
    const file = files.get(path);
    if (!file || (req.method !== 'GET' && req.method !== 'HEAD')) {
      res.writeHead(404).end();
      return;
    }
    if (path === '/' && !authenticate(req)) newViewer(res);
    if (file[1] === 'video/mp4') {
      await sendMedia(req, res, resolve(root, file[0]), file[0]);
      return;
    }
    const bytes = await readFile(resolve(root, file[0]));
    res.writeHead(200, {
      'Content-Type': file[1], 'Content-Length': bytes.length, 'Cache-Control': 'no-store',
    });
    res.end(req.method === 'HEAD' ? undefined : bytes);
  } catch (error) {
    if (res.headersSent) res.destroy();
    else res.writeHead(error.code === 'ENOENT' ? 404 : 500).end();
  }
}).listen(port, '127.0.0.1', () => console.log('Tarsier Player demo: ' + origin));
