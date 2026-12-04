
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';

const identifier = /^[a-zA-Z0-9_-]{1,100}$/;
const mediaFile = /^[a-zA-Z0-9_-]+\.(?:m3u8|ts)$/;
const cookieName = 'tarsier_play';
const mimeTypes = { m3u8: 'application/vnd.apple.mpegurl', ts: 'video/mp2t', mp4: 'video/mp4' };

class HttpError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
  }
}

function cookieValue(req, name) {
  return (req.headers.cookie ?? '').split(';').map(value => value.trim())
    .find(value => value.startsWith(name + '='))?.slice(name.length + 1);
}

function json(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(payload));
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 4096) throw new HttpError(413, 'body_too_large');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid_json');
  }
}

function parseRange(header, size) {
  if (header === undefined) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || (!match[1] && !match[2])) return false;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  if (start >= size || start > end) return false;
  return { start, end };
}

export async function sendMedia(req, res, path, name) {
  const file = await stat(path);
  if (!file.isFile()) throw new HttpError(404, 'not_found');
  const type = name.split('.').at(-1);
  const acceptsRange = type === 'ts' || type === 'mp4';
  const range = acceptsRange ? parseRange(req.headers.range, file.size) : null;
  if (range === false) {
    res.writeHead(416, { 'Content-Range': 'bytes */' + file.size, 'Cache-Control': 'no-store' });
    res.end();
    return;
  }
  const headers = {
    'Content-Type': mimeTypes[type],
    'Content-Length': range ? range.end - range.start + 1 : file.size,
    'Cache-Control': 'private, no-store',
  };
  if (acceptsRange) headers['Accept-Ranges'] = 'bytes';
  if (range) headers['Content-Range'] = 'bytes ' + range.start + '-' + range.end + '/' + file.size;
  res.writeHead(range ? 206 : 200, headers);
  if (req.method === 'HEAD') res.end();
  else await pipeline(createReadStream(path, range ?? {}), res);
}

export function createPlaybackHandler({
  mediaRoot, assets, signingKey, origin, authenticate, getAccess,
  now = Date.now, lifetimeMs = 300_000, refreshBeforeMs = 60_000, secureCookies = true,
  onEvent = () => {}, onError = () => {},
}) {
  if (!Buffer.isBuffer(signingKey) || signingKey.length < 32) {
    throw new Error('A signing key of at least 32 bytes is required');
  }
  if (lifetimeMs <= refreshBeforeMs || refreshBeforeMs < 0) {
    throw new Error('Playback token lifetime must exceed the refresh lead time');
  }
  const sessions = new Map();
  const sessionLifetimeMs = 24 * 60 * 60 * 1000;
  const events = new Set([
    'ad_start', 'ad_complete', 'ad_error', 'preview_start', 'preview_limit_reached',
    'unlock_clicked', 'content_resume', 'content_first_frame', 'ad_first_frame',
    'playback_error', 'playback_refresh',
  ]);

  function sign(text) {
    return createHmac('sha256', signingKey).update(text).digest();
  }

  function setCookie(res, session, maxAge, expiresAt) {
    const value = session.id + '.' + expiresAt;
    const token = maxAge > 0 ? value + '.' + sign(value).toString('base64url') : '';
    const attributes = [
      cookieName + '=' + token, 'Path=/media/' + session.version + '/' + session.id + '/',
      'Max-Age=' + maxAge, 'HttpOnly', 'SameSite=Lax',
    ];
    if (secureCookies) attributes.push('Secure');
    res.setHeader('Set-Cookie', attributes.join('; '));
  }

  function sendSession(res, session) {
    const expiresAt = now() + lifetimeMs;
    setCookie(res, session, Math.ceil(lifetimeMs / 1000), expiresAt);
    json(res, 200, {
      sessionId: session.id,
      manifestUrl: '/media/' + session.version + '/' + session.id + '/master.m3u8',
      mode: session.mode,
      allowedRange: { start: 0, end: session.end },
      expiresAt,
      refreshAt: expiresAt - refreshBeforeMs,
    });
  }

  function mediaSession(req, version, requestedId) {
    const token = cookieValue(req, cookieName) ?? '';
    const [id, expiry, signature, extra] = token.split('.');
    if (!id || id !== requestedId || !expiry || !signature || extra !== undefined ||
        !/^\d+$/.test(expiry) || Number(expiry) <= now()) {
      throw new HttpError(403, 'playback_denied');
    }
    const sent = Buffer.from(signature, 'base64url');
    const expected = sign(id + '.' + expiry);
    if (sent.length !== expected.length || !timingSafeEqual(sent, expected)) {
      throw new HttpError(403, 'playback_denied');
    }
    const session = sessions.get(id);
    if (!session || session.version !== version || session.endsAt <= now()) {
      throw new HttpError(403, 'playback_denied');
    }
    return session;
  }

  async function requireUser(req) {
    const user = await authenticate(req);
    if (!user || typeof user.id !== 'string') throw new HttpError(401, 'sign_in_required');
    return user;
  }

  function requireOrigin(req) {
    if (req.headers.origin !== origin) throw new HttpError(403, 'invalid_origin');
  }

  async function createSession(req, res, user) {
    const payload = await readJson(req);
    if (typeof payload?.assetId !== 'string' || !identifier.test(payload.assetId)) {
      throw new HttpError(400, 'invalid_asset');
    }
    const asset = assets[payload.assetId];
    if (!Object.hasOwn(assets, payload.assetId)) throw new HttpError(404, 'asset_not_found');
    const mode = await getAccess(user, payload.assetId);
    if (mode !== 'full' && mode !== 'preview') throw new HttpError(403, 'entitlement_required');
    const rendition = asset[mode];
    if (!rendition || !identifier.test(rendition.version) ||
        !Number.isFinite(rendition.duration) || rendition.duration <= 0) {
      throw new Error('Invalid media catalog entry for ' + payload.assetId);
    }
    for (const [id, session] of sessions) {
      if (session.endsAt <= now()) sessions.delete(id);
    }
    const session = {
      id: randomUUID(), userId: user.id, assetId: payload.assetId, mode,
      version: rendition.version, end: rendition.duration, keyId: rendition.keyId,
      endsAt: now() + sessionLifetimeMs,
    };
    sessions.set(session.id, session);
    sendSession(res, session);
  }

  async function sessionAction(req, res, user, id, action) {
    const session = sessions.get(id);
    if (!session || session.userId !== user.id || session.endsAt <= now()) {
      throw new HttpError(403, 'playback_denied');
    }
    if (action === 'end') {
      sessions.delete(id);
      setCookie(res, session, 0, 0);
      res.writeHead(204, { 'Cache-Control': 'no-store' }).end();
      return;
    }
    const mode = await getAccess(user, session.assetId);
    if (mode !== 'full' && mode !== session.mode) {
      sessions.delete(id);
      setCookie(res, session, 0, 0);
      throw new HttpError(403, 'entitlement_required');
    }
    sendSession(res, session);
  }

  async function sendEvent(req, res, user) {
    const payload = await readJson(req);
    if (!payload || !events.has(payload.name) || typeof payload.playbackId !== 'string' ||
        !identifier.test(payload.playbackId)) {
      throw new HttpError(400, 'invalid_event');
    }
    if (payload.sessionId !== null && payload.sessionId !== undefined) {
      const session = sessions.get(payload.sessionId);
      if (!session || session.userId !== user.id) throw new HttpError(403, 'playback_denied');
    }
    const safeLabel = value => typeof value === 'string' && identifier.test(value) ? value : undefined;
    await onEvent({
      name: payload.name, playbackId: payload.playbackId, sessionId: safeLabel(payload.sessionId),
      adId: safeLabel(payload.adId), reason: safeLabel(payload.reason),
      position: Number.isFinite(payload.position) && payload.position >= 0 ? payload.position : undefined,
      elapsedMs: Number.isFinite(payload.elapsedMs) && payload.elapsedMs >= 0 ? payload.elapsedMs : undefined,
    });
    res.writeHead(204, { 'Cache-Control': 'no-store' }).end();
  }

  async function media(req, res, version, requestedId, name, keyId) {
    const session = mediaSession(req, version, requestedId);
    if (keyId) {
      if (keyId !== session.keyId) throw new HttpError(403, 'playback_denied');
      const user = await requireUser(req);
      if (user.id !== session.userId) throw new HttpError(403, 'playback_denied');
      const mode = await getAccess(user, session.assetId);
      if (mode !== 'full' && mode !== session.mode) throw new HttpError(403, 'entitlement_required');
      const key = await readFile(join(mediaRoot, 'keys', version + '.key'));
      if (key.length !== 16) throw new Error('Invalid media key length');
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream', 'Content-Length': key.length,
        'Cache-Control': 'private, no-store',
      });
      res.end(req.method === 'HEAD' ? undefined : key);
      return;
    }
    if (!mediaFile.test(name)) throw new HttpError(404, 'not_found');
    await sendMedia(req, res, join(mediaRoot, 'media', version, name), name);
  }

  return async function handlePlayback(req, res) {
    const pathname = new URL(req.url, origin).pathname;
    if (!pathname.startsWith('/api/playback/') && !pathname.startsWith('/media/')) return false;
    res.setHeader('X-Content-Type-Options', 'nosniff');
    try {
      if (pathname.startsWith('/media/')) {
        if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'method_not_allowed');
        const match = /^\/media\/([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_-]+)\/(?:(keys)\/)?([a-zA-Z0-9_.-]+)$/.exec(pathname);
        if (!match || !identifier.test(match[1])) throw new HttpError(404, 'not_found');
        await media(req, res, match[1], match[2], match[4], match[3] ? match[4] : null);
      } else {
        if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed');
        requireOrigin(req);
        const user = await requireUser(req);
        const action = /^\/api\/playback\/sessions\/([a-zA-Z0-9_-]+)\/(refresh|end)$/.exec(pathname);
        if (pathname === '/api/playback/sessions') await createSession(req, res, user);
        else if (pathname === '/api/playback/events') await sendEvent(req, res, user);
        else if (action) await sessionAction(req, res, user, action[1], action[2]);
        else throw new HttpError(404, 'not_found');
      }
    } catch (error) {
      if (res.headersSent || res.destroyed) {
        if (!res.destroyed) res.destroy();
      } else if (error instanceof HttpError) {
        json(res, error.status, { code: error.message });
      } else if (error?.code === 'ENOENT') {
        json(res, 404, { code: 'not_found' });
      } else {
        onError(error);
        json(res, 500, { code: 'playback_service_error' });
      }
    }
    return true;
  };
}
