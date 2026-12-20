import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const secret = 'testing-secret-with-at-least-32-characters';
const authCookie = name => {
  const token = `${name}-token`;
  const sig = createHmac('sha256', secret).update(token).digest('base64');
  return `better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`;
};
let created = 0;
let closeFailures = 0;
const calls = [];
const miniflare = new Miniflare(convertV4MiniflareOptions({
  modules: true, scriptPath: '.wrangler/test-bundle/index.js',
  compatibilityDate: '2026-12-19', compatibilityFlags: ['nodejs_compat'],
  bindings: { RTC_EXPERIMENTAL: 'true', BETTER_AUTH_URL: 'http://localhost', BETTER_AUTH_SECRET: secret,
    GOOGLE_CLIENT_ID: 'test', GOOGLE_CLIENT_SECRET: 'test',
    CLOUDFLARE_REALTIME_APP_ID: 'test-app', CLOUDFLARE_REALTIME_APP_SECRET: 'test-app-secret',
    CLOUDFLARE_TURN_KEY_ID: 'test-turn', CLOUDFLARE_TURN_API_TOKEN: 'test-turn-secret' },
  d1Databases: ['DB'], r2Buckets: ['MEDIA_BUCKET'], durableObjects: { DEVICE_HUB: { className: 'DeviceHubDO', useSQLite: true } },
  outboundService: async request => {
    const url = new URL(request.url);
    assert.equal(url.origin, 'https://rtc.live.cloudflare.com');
    calls.push(url.pathname);
    if (url.pathname.endsWith('/credentials/generate-ice-servers')) {
      assert.equal(request.headers.get('Authorization'), 'Bearer test-turn-secret');
      assert.deepEqual(await request.json(), { ttl: 600 });
      return Response.json({ iceServers: [{ urls: ['stun:stun.cloudflare.com:3478'] },
        { urls: ['turn:turn.cloudflare.com:3478'], username: 'user', credential: 'temporary' }] });
    }
    assert.equal(request.headers.get('Authorization'), 'Bearer test-app-secret');
    if (url.pathname.endsWith('/sessions/new')) return Response.json({ sessionId: ++created === 1 ? 'publisher' : 'viewer' });
    if (url.pathname.endsWith('/publisher/tracks/new')) {
      const body = await request.json();
      assert.deepEqual(body.tracks, [{ location: 'local', mid: '0', trackName: 'screen' }]);
      return Response.json({ requiresImmediateRenegotiation: false, tracks: [{ mid: '0', trackName: 'screen' }],
        sessionDescription: { type: 'answer', sdp: 'server-answer' } });
    }
    if (url.pathname.endsWith('/viewer/tracks/new')) {
      assert.deepEqual(await request.json(), { tracks: [{ location: 'remote', sessionId: 'publisher', trackName: 'screen' }] });
      return Response.json({ requiresImmediateRenegotiation: true, tracks: [{ mid: '4', trackName: 'screen', sessionId: 'publisher' }],
        sessionDescription: { type: 'offer', sdp: 'server-offer' } });
    }
    if (url.pathname.endsWith('/viewer/renegotiate')) {
      assert.deepEqual(await request.json(), { sessionDescription: { type: 'answer', sdp: 'viewer-answer' } });
      return Response.json({});
    }
    if (url.pathname.endsWith('/tracks/close')) {
      const body = await request.json();
      assert.equal(body.force, true);
      if (url.pathname.includes('/publisher/') && closeFailures++ === 0) return new Response('', { status: 503 });
      return Response.json({ tracks: body.tracks });
    }
    throw new Error(`Unexpected outbound request ${url.pathname}`);
  },
}));
const db = await miniflare.getD1Database('DB');
try {
  const schemas = [
    'CREATE TABLE "user" (id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE, "emailVerified" INTEGER NOT NULL, image TEXT, "createdAt" INTEGER NOT NULL, "updatedAt" INTEGER NOT NULL)',
    'CREATE TABLE session (id TEXT PRIMARY KEY, "expiresAt" INTEGER NOT NULL, token TEXT NOT NULL UNIQUE, "createdAt" INTEGER NOT NULL, "updatedAt" INTEGER NOT NULL, "ipAddress" TEXT, "userAgent" TEXT, "userId" TEXT NOT NULL)',
    'CREATE TABLE devices (id TEXT PRIMARY KEY, parent_id TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, revoked_at INTEGER, is_online INTEGER NOT NULL DEFAULT 0, last_seen INTEGER NOT NULL DEFAULT 0, UNIQUE(id,parent_id))',
    "CREATE TABLE rtc_sessions (id TEXT PRIMARY KEY, device_id TEXT NOT NULL, parent_id TEXT NOT NULL, role TEXT NOT NULL, owner_session_id TEXT, state TEXT NOT NULL, track_name TEXT, mid TEXT, publisher_id TEXT, provider_closed_at INTEGER, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)",
  ];
  for (const sql of schemas) await db.prepare(sql).run();
  const now = Date.now();
  for (const user of ['parent', 'other']) {
    await db.prepare('INSERT INTO "user" (id,name,email,"emailVerified","createdAt","updatedAt") VALUES (?,?,?,?,?,?)')
      .bind(user, user, `${user}@example.test`, 1, now, now).run();
    await db.prepare('INSERT INTO session (id,"expiresAt",token,"createdAt","updatedAt","userId") VALUES (?,?,?,?,?,?)')
      .bind(`${user}-session`, now + 3600000, `${user}-token`, now, now, user).run();
  }
  const deviceToken = 'x'.repeat(43);
  const tokenHash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(deviceToken))), b => b.toString(16).padStart(2, '0')).join('');
  await db.prepare('INSERT INTO devices (id,parent_id,token_hash) VALUES (?,?,?)').bind('device', 'parent', tokenHash).run();
  const parent = { Cookie: authCookie('parent'), Origin: 'http://localhost' };
  const other = { Cookie: authCookie('other'), Origin: 'http://localhost' };
  const device = { Authorization: `Bearer ${deviceToken}` };
  async function api(method, path, body, headers = {}) {
    const response = await miniflare.dispatchFetch('http://localhost' + path, {
      method, headers: { ...headers, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    return { status: response.status, json: text ? JSON.parse(text) : null };
  }
  assert.equal((await api('POST', '/api/rtc/session', { device_id: 'device' }, other)).status, 401);
  assert.equal(calls.length, 0);
  assert.equal((await api('POST', '/api/rtc/turn-credentials', { device_id: 'device' }, parent)).json.iceServers.length, 2);
  const publisher = await api('POST', '/api/rtc/session', { device_id: 'device' }, device);
  assert.equal(publisher.status, 201);
  assert.equal(publisher.json.role, 'publisher');
  const viewer = await api('POST', '/api/rtc/session', { device_id: 'device' }, parent);
  assert.equal(viewer.json.role, 'subscriber');
  const pub = { device_id: 'device', track_name: 'screen', mid: '0', session_description: { type: 'offer', sdp: 'client-offer' } };
  assert.equal((await api('POST', '/api/rtc/sessions/publisher/tracks', pub, parent)).status, 401);
  assert.equal((await api('POST', '/api/rtc/sessions/publisher/tracks', pub, device)).json.sessionDescription.sdp, 'server-answer');
  assert.equal((await api('POST', '/api/rtc/sessions/publisher/tracks', pub, device)).status, 409);
  assert.equal((await api('GET', '/api/rtc/publications?device_id=device', null, parent)).json.items[0].track_name, 'screen');
  const sub = { device_id: 'device', subscriber_session_id: 'viewer', publisher_session_id: 'publisher', track_name: 'screen' };
  assert.equal((await api('POST', '/api/rtc/subscribe', sub, other)).status, 401);
  const subscribed = await api('POST', '/api/rtc/subscribe', sub, parent);
  assert.equal(subscribed.json.sessionDescription.type, 'offer');
  assert.equal(subscribed.json.mid, '4');
  assert.equal((await api('POST', '/api/rtc/subscribe', sub, parent)).status, 409);
  const ans = { device_id: 'device', session_description: { type: 'answer', sdp: 'viewer-answer' } };
  assert.equal((await api('PUT', '/api/rtc/sessions/viewer/renegotiate', ans, parent)).status, 200);
  assert.equal((await api('PUT', '/api/rtc/sessions/viewer/renegotiate', ans, parent)).status, 409);
  assert.equal((await api('DELETE', '/api/rtc/sessions/viewer', { device_id: 'device' }, parent)).status, 200);
  assert.equal((await api('DELETE', '/api/rtc/sessions/viewer', { device_id: 'device' }, parent)).status, 200);
  // Provider failure is reported and its closure record remains retryable.
  assert.equal((await api('DELETE', '/api/devices/device', null, parent)).status, 503);
  assert.equal((await api('DELETE', '/api/devices/device', null, parent)).status, 204);
  assert.equal(closeFailures, 2);
  const records = await db.prepare('SELECT id,state,provider_closed_at FROM rtc_sessions ORDER BY id').all();
  assert.equal(records.results.every(r => r.state === 'CLOSED' && r.provider_closed_at), true);
} finally {
  await miniflare.dispose();
}
// Feature is off unless explicitly enabled by the operator.
const disabled = new Miniflare(convertV4MiniflareOptions({ modules: true, scriptPath: '.wrangler/test-bundle/index.js',
  compatibilityDate: '2026-12-19', compatibilityFlags: ['nodejs_compat'] }));
try {
  const response = await disabled.dispatchFetch('http://localhost/api/rtc/session', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ device_id: 'device' }),
  });
  assert.equal(response.status, 503);
} finally { await disabled.dispose(); }
