
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createPlaybackHandler } from '../server/playback.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'tarsier-test-'));
  const keys = join(root, 'keys');
  await mkdir(keys);
  for (const version of ['sample-full', 'sample-preview']) {
    const folder = join(root, 'media', version);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'master.m3u8'), '#EXTM3U\n');
    await writeFile(join(folder, '360p.m3u8'), '#EXTM3U\n');
    await writeFile(join(folder, '360p-00000.ts'), Buffer.from([1, 2, 3, 4]));
    await writeFile(join(keys, version + '.key'), Buffer.alloc(16, version === 'sample-full' ? 13 : 42));
  }
  const assets = {
    sample: {
      full: { version: 'sample-full', keyId: 'full-key', duration: 40 },
      preview: { version: 'sample-preview', keyId: 'preview-key', duration: 10 },
    },
  };
  let time = 1_000_000;
  const access = { alice: 'preview', bob: 'full' };
  const events = [];
  let handler;
  const server = createServer((req, res) => handler(req, res).then(handled => {
    if (!handled) res.writeHead(404).end();
  }).catch(() => res.writeHead(500).end()));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await rm(root, { force: true, recursive: true });
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  handler = createPlaybackHandler({
    assets, mediaRoot: root, origin: base, signingKey: Buffer.alloc(32, 77), secureCookies: false,
    lifetimeMs: 2000, refreshBeforeMs: 500, now: () => time,
    authenticate: req => {
      const id = /(?:^|;\s*)viewer=(alice|bob)(?:;|$)/.exec(req.headers.cookie ?? '')?.[1];
      return id ? { id } : null;
    },
    getAccess: user => access[user.id],
    onEvent: event => events.push(event),
  });

  function get(path, { user, token, range } = {}) {
    const cookie = [user && 'viewer=' + user, token].filter(Boolean).join('; ');
    return fetch(base + path, { headers: { Cookie: cookie, ...(range ? { Range: range } : {}) } });
  }
  function post(path, user = 'alice', payload, origin = base) {
    return fetch(base + '/api/playback/' + path, {
      method: 'POST',
      headers: { Cookie: 'viewer=' + user, Origin: origin, 'Content-Type': 'application/json' },
      body: payload === undefined ? undefined : JSON.stringify(payload),
    });
  }
  async function session(user = 'alice') {
    const response = await post('sessions', user, { assetId: 'sample' });
    const cookie = response.headers.get('set-cookie');
    assert.equal(response.status, 200);
    const value = await response.json();
    assert.match(cookie, new RegExp('Path=' + value.manifestUrl.replace('master.m3u8', '')));
    return { ...value, token: cookie.split(';')[0], directory: value.manifestUrl.replace('master.m3u8', '') };
  }
  return { get, post, session, access, events, advance: ms => { time += ms; } };
}

test('playlists, segments and keys require the cookie for their own media session', async t => {
  const { get, post, session } = await fixture(t);
  assert.equal((await post('sessions', 'nobody', { assetId: 'sample' })).status, 401);
  assert.equal((await post('sessions', 'alice', { assetId: 'sample' }, 'https://other.example')).status, 403);
  const preview = await session();
  const full = await session('bob');
  assert.equal(preview.mode, 'preview');
  assert.deepEqual(preview.allowedRange, { start: 0, end: 10 });
  for (const file of ['master.m3u8', '360p.m3u8', '360p-00000.ts', 'keys/full-key']) {
    assert.equal((await get(full.directory + file)).status, 403);
    assert.equal((await get(full.directory + file, { user: 'alice', token: preview.token })).status, 403);
  }
  assert.equal((await get(preview.manifestUrl, { token: preview.token })).status, 200);
  const range = await get(preview.directory + '360p-00000.ts', { token: preview.token, range: 'bytes=1-2' });
  assert.equal(range.status, 206);
  assert.equal(range.headers.get('Content-Range'), 'bytes 1-2/4');
  assert.deepEqual(new Uint8Array(await range.arrayBuffer()), Uint8Array.of(2, 3));
  const key = preview.directory + 'keys/preview-key';
  assert.equal((await get(key, { token: preview.token })).status, 401);
  assert.equal((await get(key, { user: 'bob', token: preview.token })).status, 403);
  assert.equal((await get(preview.directory + 'keys/full-key', { user: 'alice', token: preview.token })).status, 403);
  const allowed = await get(key, { user: 'alice', token: preview.token });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.headers.get('Cache-Control'), 'private, no-store');
  assert.deepEqual(Buffer.from(await allowed.arrayBuffer()), Buffer.alloc(16, 42));
});

test('expiry, refresh, unlock, revocation and ending one session preserve boundaries', async t => {
  const { get, post, session, access, advance } = await fixture(t);
  const preview = await session();
  const second = await session();
  assert.equal((await get(preview.manifestUrl, { token: second.token })).status, 403);
  assert.equal((await post('sessions/' + second.sessionId + '/end')).status, 204);
  assert.equal((await get(preview.manifestUrl, { token: preview.token })).status, 200);
  assert.equal((await get(second.manifestUrl, { token: second.token })).status, 403);
  advance(2000);
  assert.equal((await get(preview.manifestUrl, { token: preview.token })).status, 403);
  assert.equal((await post('sessions/' + preview.sessionId + '/refresh', 'bob')).status, 403);
  const refreshed = await post('sessions/' + preview.sessionId + '/refresh');
  assert.equal(refreshed.status, 200);
  const token = refreshed.headers.get('set-cookie').split(';')[0];
  assert.equal((await get(preview.manifestUrl, { token })).status, 200);
  access.alice = 'full';
  assert.equal((await (await post('sessions/' + preview.sessionId + '/refresh')).json()).mode, 'preview');
  const full = await session();
  assert.equal(full.mode, 'full');
  access.alice = 'preview';
  const key = full.directory + 'keys/full-key';
  assert.equal((await get(key, { user: 'alice', token: full.token })).status, 403);
  assert.equal((await post('sessions/' + full.sessionId + '/refresh')).status, 403);
  assert.equal((await get(full.manifestUrl, { token: full.token })).status, 403);
});

test('telemetry accepts supported events for the caller session without recording provided secrets', async t => {
  const { post, session, events } = await fixture(t);
  const playback = await session();
  const event = { name: 'preview_limit_reached', playbackId: 'play-1', sessionId: playback.sessionId, position: 10, token: 'private' };
  assert.equal((await post('events', 'bob', event)).status, 403);
  assert.equal((await post('events', 'alice', event)).status, 204);
  assert.equal(events.length, 1);
  assert.equal(events[0].position, 10);
  assert.equal(Object.hasOwn(events[0], 'token'), false);
});
