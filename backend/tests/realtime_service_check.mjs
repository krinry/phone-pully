import assert from 'node:assert/strict';
import { createSfuSession, publishTrack, subscribeTrack, answerOffer, closeTrack, turnCredentials } from '../src/services/realtime.ts';

const env = { CLOUDFLARE_REALTIME_APP_ID: 'app-id', CLOUDFLARE_REALTIME_APP_SECRET: 'app-secret',
  CLOUDFLARE_TURN_KEY_ID: 'turn-id', CLOUDFLARE_TURN_API_TOKEN: 'turn-secret' };
const offer = { type: 'offer', sdp: 'v=0\r\n' }, answer = { type: 'answer', sdp: 'v=0\r\n' };
const expectations = [
  { path: '/apps/app-id/sessions/new', method: 'POST', body: undefined, result: { sessionId: 'publisher' } },
  { path: '/apps/app-id/sessions/publisher/tracks/new', method: 'POST',
    body: { sessionDescription: offer, tracks: [{ location: 'local', mid: '0', trackName: 'screen' }] },
    result: { requiresImmediateRenegotiation: false, tracks: [{ mid: '0', trackName: 'screen' }], sessionDescription: answer } },
  { path: '/apps/app-id/sessions/viewer/tracks/new', method: 'POST',
    body: { tracks: [{ location: 'remote', sessionId: 'publisher', trackName: 'screen' }] },
    result: { requiresImmediateRenegotiation: true, tracks: [{ mid: '4', trackName: 'screen', sessionId: 'publisher' }], sessionDescription: offer } },
  { path: '/apps/app-id/sessions/viewer/renegotiate', method: 'PUT', body: { sessionDescription: answer }, result: {} },
  { path: '/apps/app-id/sessions/viewer/tracks/close', method: 'PUT',
    body: { tracks: [{ mid: '4' }], force: true }, result: { tracks: [{ mid: '4' }] } },
  { path: '/turn/keys/turn-id/credentials/generate-ice-servers', method: 'POST', body: { ttl: 600 },
    result: { iceServers: [{ urls: ['stun:stun.cloudflare.com:3478'] },
      { urls: ['turn:turn.cloudflare.com:3478'], username: 'short', credential: 'secret' }] } },
];
globalThis.fetch = async (url, options) => {
  const expected = expectations.shift();
  assert.ok(expected, `Unexpected provider request to ${url}`);
  assert.equal(url, 'https://rtc.live.cloudflare.com/v1' + expected.path);
  assert.equal(options.method, expected.method);
  assert.equal(options.headers.Authorization, expected.path.startsWith('/turn') ? 'Bearer turn-secret' : 'Bearer app-secret');
  assert.deepEqual(options.body === undefined ? undefined : JSON.parse(options.body), expected.body);
  return Response.json(expected.result);
};
assert.equal(await createSfuSession(env), 'publisher');
assert.deepEqual(await publishTrack(env, 'publisher', offer, 'screen', '0'),
  { sessionDescription: answer, mid: '0', trackName: 'screen' });
assert.deepEqual(await subscribeTrack(env, 'viewer', 'publisher', 'screen'),
  { sessionDescription: offer, mid: '4', trackName: 'screen', publisherSessionId: 'publisher', requiresImmediateRenegotiation: true });
await answerOffer(env, 'viewer', answer);
await closeTrack(env, 'viewer', '4');
assert.equal((await turnCredentials(env)).iceServers.length, 2);
assert.equal(expectations.length, 0);
// A 200 response with per-track errors or inconsistent metadata is not success.
globalThis.fetch = async () => Response.json({ tracks: [{ errorCode: 'bad' }] });
await assert.rejects(publishTrack(env, 'publisher', offer, 'screen', '0'), { message: 'Realtime provider request failed' });
globalThis.fetch = async () => Response.json({ requiresImmediateRenegotiation: true, tracks: [{ mid: '4', trackName: 'other', sessionId: 'publisher' }], sessionDescription: offer });
await assert.rejects(subscribeTrack(env, 'viewer', 'publisher', 'screen'));
let called = false;
globalThis.fetch = async () => { called = true; throw new Error('should not be called'); };
await assert.rejects(createSfuSession({ ...env, CLOUDFLARE_REALTIME_APP_ID: '../../bad' }));
assert.equal(called, false);
