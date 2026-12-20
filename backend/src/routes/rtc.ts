import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { auth } from '../auth';
import { sha256 } from '../crypto';
import type { Env } from '../env';
import { answerOffer, closeTrack, createSfuSession, publishTrack, RealtimeError, subscribeTrack, turnCredentials } from '../services/realtime';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const track = z.string().regex(/^[A-Za-z0-9_.-]{1,80}$/);
const mid = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const sdp = z.string().min(1).max(131072);
const description = (type: 'offer' | 'answer') => z.object({ type: z.literal(type), sdp }).strict();
const deviceBody = z.object({ device_id: id }).strict();
type Actor = { deviceId: string; parentId: string; role: 'device' | 'parent'; sessionId?: string };
type RtcSession = { id: string; device_id: string; parent_id: string; role: 'publisher' | 'subscriber';
  owner_session_id: string | null; state: string; mid: string | null; provider_closed_at: number | null; track_name: string | null; publisher_id: string | null; expires_at: number };

// Parent requests use a verified Better Auth session and CSRF origin. A bearer
// device credential can never be used for a parent session or another device.
async function actor(env: Env, headers: Headers, deviceId: string, mutation = true): Promise<Actor | null> {
  const authorization = headers.get('Authorization');
  if (authorization !== null) {
    const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(authorization);
    if (!match) return null;
    const device = await env.DB.prepare('SELECT id,parent_id FROM devices WHERE id=? AND token_hash=? AND revoked_at IS NULL')
      .bind(deviceId, await sha256(match[1])).first<{ id: string; parent_id: string }>();
    return device ? { role: 'device', deviceId: device.id, parentId: device.parent_id } : null;
  }
  if (mutation && headers.get('Origin') !== new URL(env.BETTER_AUTH_URL).origin) return null;
  const session = await auth(env).api.getSession({ headers });
  if (!session) return null;
  const device = await env.DB.prepare('SELECT id FROM devices WHERE id=? AND parent_id=? AND revoked_at IS NULL')
    .bind(deviceId, session.user.id).first();
  return device ? { role: 'parent', deviceId, parentId: session.user.id, sessionId: session.session.id } : null;
}
async function ownedSession(env: Env, a: Actor, sessionId: string): Promise<RtcSession | null> {
  return env.DB.prepare(`SELECT id,device_id,parent_id,role,owner_session_id,state,mid,provider_closed_at,track_name,publisher_id,expires_at FROM rtc_sessions
    WHERE id=? AND device_id=? AND parent_id=? AND role=? AND (role='publisher' OR owner_session_id=?)`)
    .bind(sessionId, a.deviceId, a.parentId, a.role === 'device' ? 'publisher' : 'subscriber', a.sessionId ?? '').first<RtcSession>();
}
async function failSession(env: Env, idValue: string): Promise<void> {
  await env.DB.prepare("UPDATE rtc_sessions SET state='ERROR' WHERE id=? AND state='BUSY'").bind(idValue).run();
}
async function closeLateTrack(env: Env, sessionId: string, trackMid: string): Promise<void> {
  // Preserve a retryable closure obligation even if the provider is unavailable.
  await env.DB.prepare('UPDATE rtc_sessions SET mid=?,provider_closed_at=NULL WHERE id=?').bind(trackMid, sessionId).run();
  try {
    await closeTrack(env, sessionId, trackMid);
    await env.DB.prepare('UPDATE rtc_sessions SET provider_closed_at=? WHERE id=? AND mid=?')
      .bind(Date.now(), sessionId, trackMid).run();
  } catch { /* retained for revoke/retention retry; never expose SDP or secrets */ }
}

const rtc = new Hono<{ Bindings: Env }>();
rtc.use('*', bodyLimit({ maxSize: 140000, onError: c => c.json({ error: 'Request too large' }, 413) }));
rtc.get('/status', c => {
  c.header('Cache-Control', 'no-store');
  const enabled = c.env.RTC_EXPERIMENTAL === 'true';
  const configured = Boolean(
    c.env.CLOUDFLARE_REALTIME_APP_ID &&
    c.env.CLOUDFLARE_REALTIME_APP_SECRET &&
    c.env.CLOUDFLARE_TURN_KEY_ID &&
    c.env.CLOUDFLARE_TURN_API_TOKEN
  );
  return c.json({ enabled, configured });
});
// Disabled by default until actual SFU lifecycle, revocation, and Android consent
// are tested. Enabling this is not a production readiness signal.
rtc.use('*', async (c, next) => {
  c.header('Cache-Control', 'no-store');
  if (c.env.RTC_EXPERIMENTAL !== 'true') return c.json({ error: 'Realtime is disabled' }, 503);
  await next();
});
rtc.post('/turn-credentials', async c => {
  const body = deviceBody.safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json({ error: 'Invalid request' }, 400);
  if (!await actor(c.env, c.req.raw.headers, body.data.device_id)) return c.json({ error: 'Unauthorized' }, 401);
  try { return c.json(await turnCredentials(c.env)); } catch { return c.json({ error: 'Realtime provider unavailable' }, 502); }
});
rtc.post('/session', async c => {
  const body = deviceBody.safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json({ error: 'Invalid request' }, 400);
  const a = await actor(c.env, c.req.raw.headers, body.data.device_id);
  if (!a) return c.json({ error: 'Unauthorized' }, 401);
  const role = a.role === 'device' ? 'publisher' : 'subscriber';
  if (role === 'publisher') {
    // Retire stale publisher sessions for this device so a phone restart never hits a 30-min 429 lockout.
    const oldPubs = await c.env.DB.prepare(`UPDATE rtc_sessions SET state='CLOSED'
      WHERE device_id=? AND parent_id=? AND role='publisher' AND state NOT IN ('CLOSED','ERROR')
      RETURNING id,mid,provider_closed_at`).bind(a.deviceId, a.parentId)
      .all<{ id: string; mid: string | null; provider_closed_at: number | null }>();
    for (const old of oldPubs.results) {
      if (old.mid && !old.provider_closed_at) {
        c.executionCtx.waitUntil(closeLateTrack(c.env, old.id, old.mid));
      }
    }
  } else {
    const count = await c.env.DB.prepare(`SELECT COUNT(*) AS count FROM rtc_sessions WHERE device_id=? AND parent_id=?
      AND role='subscriber' AND state NOT IN ('ERROR','CLOSED') AND expires_at>?`).bind(a.deviceId, a.parentId, Date.now()).first<{ count: number }>();
    if ((count?.count ?? 0) >= 8) return c.json({ error: 'Session limit reached' }, 429);
  }
  try {
    const sessionId = await createSfuSession(c.env);
    const now = Date.now(), expires = now + 30 * 60_000;
    const result = await c.env.DB.prepare(`INSERT INTO rtc_sessions (id,device_id,parent_id,role,owner_session_id,state,created_at,expires_at)
      SELECT ?,?,?,?,?,'NEW',?,? WHERE EXISTS (SELECT 1 FROM devices WHERE id=? AND parent_id=? AND revoked_at IS NULL)
      AND (SELECT COUNT(*) FROM rtc_sessions WHERE device_id=? AND parent_id=? AND role=?
        AND state NOT IN ('ERROR','CLOSED') AND expires_at>?) < ?`)
      .bind(sessionId, a.deviceId, a.parentId, role, a.sessionId ?? null, now, expires, a.deviceId, a.parentId,
        a.deviceId, a.parentId, role, now, role === 'publisher' ? 2 : 8).run();
    if (!result.meta.changes) return c.json({ error: 'Session could not be registered' }, 409);
    return c.json({ session_id: sessionId, role, expires_at: expires }, 201);
  } catch (err) {
    const code = err instanceof RealtimeError ? err.code : undefined;
    return c.json({ error: 'Realtime provider unavailable', ...(code ? { code } : {}) }, 502);
  }
});
rtc.post('/bootstrap', async c => {
  const body = deviceBody.safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json({ error: 'Invalid request' }, 400);
  const a = await actor(c.env, c.req.raw.headers, body.data.device_id);
  if (!a) return c.json({ error: 'Unauthorized' }, 401);
  const role = a.role === 'device' ? 'publisher' : 'subscriber';
  if (role === 'publisher') {
    const oldPubs = await c.env.DB.prepare(`UPDATE rtc_sessions SET state='CLOSED'
      WHERE device_id=? AND parent_id=? AND role='publisher' AND state NOT IN ('CLOSED','ERROR')
      RETURNING id,mid,provider_closed_at`).bind(a.deviceId, a.parentId)
      .all<{ id: string; mid: string | null; provider_closed_at: number | null }>();
    for (const old of oldPubs.results) {
      if (old.mid && !old.provider_closed_at) c.executionCtx.waitUntil(closeLateTrack(c.env, old.id, old.mid));
    }
  }
  try {
    const [turn, sessionId] = await Promise.all([turnCredentials(c.env), createSfuSession(c.env)]);
    const now = Date.now(), expires = now + 30 * 60_000;
    const result = await c.env.DB.prepare(`INSERT INTO rtc_sessions (id,device_id,parent_id,role,owner_session_id,state,created_at,expires_at)
      SELECT ?,?,?,?,?,'NEW',?,? WHERE EXISTS (SELECT 1 FROM devices WHERE id=? AND parent_id=? AND revoked_at IS NULL)`)
      .bind(sessionId, a.deviceId, a.parentId, role, a.sessionId ?? null, now, expires, a.deviceId, a.parentId).run();
    if (!result.meta.changes) return c.json({ error: 'Session could not be registered' }, 409);
    return c.json({ session_id: sessionId, role, expires_at: expires, iceServers: turn.iceServers }, 201);
  } catch (err) {
    const code = err instanceof RealtimeError ? err.code : undefined;
    return c.json({ error: 'Realtime provider unavailable', ...(code ? { code } : {}) }, 502);
  }
});
rtc.post('/sessions/:sessionId/tracks', async c => {
  const body = z.object({ device_id: id, track_name: track, mid, session_description: description('offer') }).strict()
    .safeParse(await c.req.json().catch(() => null));
  if (!body.success || !id.safeParse(c.req.param('sessionId')).success) return c.json({ error: 'Invalid request' }, 400);
  const a = await actor(c.env, c.req.raw.headers, body.data.device_id);
  if (!a || a.role !== 'device') return c.json({ error: 'Unauthorized' }, 401);
  const sid = c.req.param('sessionId');
  // Single atomic transition replaces separate ownedSession + transition round-trips.
  const claim = await c.env.DB.prepare(`UPDATE rtc_sessions SET state='BUSY'
    WHERE id=? AND device_id=? AND parent_id=? AND role='publisher' AND state='NEW' AND expires_at>?
    AND EXISTS (SELECT 1 FROM devices WHERE id=? AND parent_id=? AND revoked_at IS NULL)`)
    .bind(sid, a.deviceId, a.parentId, Date.now(), a.deviceId, a.parentId).run();
  if (!claim.meta.changes) return c.json({ error: 'Session is not available' }, 409);
  const session = { id: sid };
  try {
    const result = await publishTrack(c.env, session.id, body.data.session_description as { type: 'offer'; sdp: string }, body.data.track_name, body.data.mid);
    const updated = await c.env.DB.prepare(`UPDATE rtc_sessions SET state='READY',mid=?,track_name=? WHERE id=? AND state='BUSY' AND expires_at>?
      AND EXISTS (SELECT 1 FROM devices WHERE id=? AND parent_id=? AND revoked_at IS NULL)`)
      .bind(result.mid, result.trackName, session.id, Date.now(), a.deviceId, a.parentId).run();
    if (!updated.meta.changes) {
      await closeLateTrack(c.env, session.id, result.mid);
      return c.json({ error: 'Session authorization changed' }, 409);
    }
    return c.json(result);
  } catch (err) {
    await failSession(c.env, session.id);
    const code = err instanceof RealtimeError ? err.code : undefined;
    return c.json({ error: `Realtime provider unavailable${code ? ` (${code})` : ''}; create a new session`, ...(code ? { code } : {}) }, 502);
  }
});
rtc.get('/publications', async c => {
  const deviceId = id.safeParse(c.req.query('device_id'));
  if (!deviceId.success) return c.json({ error: 'Invalid request' }, 400);
  const a = await actor(c.env, c.req.raw.headers, deviceId.data, false);
  if (!a || a.role !== 'parent') return c.json({ error: 'Unauthorized' }, 401);
  const rows = await c.env.DB.prepare(`SELECT id AS session_id,track_name,expires_at FROM rtc_sessions
    WHERE device_id=? AND parent_id=? AND role='publisher' AND state='READY' AND expires_at>? ORDER BY created_at DESC LIMIT 2`)
    .bind(a.deviceId, a.parentId, Date.now()).all();
  return c.json({ items: rows.results });
});
rtc.post('/subscribe', async c => {
  const body = z.object({ device_id: id, subscriber_session_id: id, publisher_session_id: id, track_name: track }).strict()
    .safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json({ error: 'Invalid request' }, 400);
  const a = await actor(c.env, c.req.raw.headers, body.data.device_id);
  if (!a || a.role !== 'parent') return c.json({ error: 'Unauthorized' }, 401);
  const now = Date.now();
  // Single atomic D1 update verifies ownership, active publication, and state transition in one hop.
  const claim = await c.env.DB.prepare(`UPDATE rtc_sessions SET state='BUSY'
    WHERE id=? AND device_id=? AND parent_id=? AND role='subscriber' AND owner_session_id=? AND state='NEW' AND expires_at>?
    AND EXISTS (SELECT 1 FROM devices WHERE id=? AND parent_id=? AND revoked_at IS NULL)
    AND EXISTS (SELECT 1 FROM rtc_sessions WHERE id=? AND device_id=? AND parent_id=? AND role='publisher' AND state='READY' AND track_name=? AND expires_at>?)`)
    .bind(body.data.subscriber_session_id, a.deviceId, a.parentId, a.sessionId ?? '', now,
      a.deviceId, a.parentId,
      body.data.publisher_session_id, a.deviceId, a.parentId, body.data.track_name, now).run();
  if (!claim.meta.changes) {
    const [sub, pub] = await c.env.DB.batch([
      c.env.DB.prepare(`SELECT id FROM rtc_sessions WHERE id=? AND device_id=? AND parent_id=? AND role='subscriber' AND owner_session_id=? AND expires_at>?`)
        .bind(body.data.subscriber_session_id, a.deviceId, a.parentId, a.sessionId ?? '', now),
      c.env.DB.prepare(`SELECT id FROM rtc_sessions WHERE id=? AND device_id=? AND parent_id=? AND role='publisher' AND state='READY' AND track_name=? AND expires_at>?`)
        .bind(body.data.publisher_session_id, a.deviceId, a.parentId, body.data.track_name, now),
    ]);
    if (!sub.results.length || !pub.results.length) return c.json({ error: 'Not found' }, 404);
    return c.json({ error: 'Session is not available' }, 409);
  }
  const session = { id: body.data.subscriber_session_id };
  try {
    const result = await subscribeTrack(c.env, session.id, body.data.publisher_session_id, body.data.track_name);
    const update = await c.env.DB.prepare(`UPDATE rtc_sessions SET state='AWAITING_ANSWER',mid=?,track_name=?,publisher_id=?
      WHERE id=? AND state='BUSY' AND expires_at>? AND EXISTS (SELECT 1 FROM devices WHERE id=? AND parent_id=? AND revoked_at IS NULL)
      AND EXISTS (SELECT 1 FROM rtc_sessions WHERE id=? AND device_id=? AND parent_id=? AND state='READY' AND expires_at>?)`)
      .bind(result.mid, result.trackName, result.publisherSessionId, session.id, Date.now(), a.deviceId, a.parentId,
        result.publisherSessionId, a.deviceId, a.parentId, Date.now()).run();
    if (!update.meta.changes) {
      await closeLateTrack(c.env, session.id, result.mid);
      return c.json({ error: 'Session authorization changed' }, 409);
    }
    return c.json(result);
  } catch (err) {
    await failSession(c.env, session.id);
    const code = err instanceof RealtimeError ? err.code : undefined;
    const staleCodes = new Set(['empty_track_error', 'track_not_found', 'session_not_found', 'not_found']);
    if (code && staleCodes.has(code)) {
      await c.env.DB.prepare("UPDATE rtc_sessions SET state='CLOSED' WHERE id=? AND device_id=? AND parent_id=? AND role='publisher'")
        .bind(body.data.publisher_session_id, a.deviceId, a.parentId).run();
      return c.json({ error: 'Phone screen stream ended; tap Start again to reconnect.', code, stale_publisher: true }, 409);
    }
    return c.json({ error: `Realtime provider unavailable${code ? ` (${code})` : ''}; create a new session`, ...(code ? { code } : {}) }, 502);
  }
});
rtc.put('/sessions/:sessionId/renegotiate', async c => {
  const body = z.object({ device_id: id, session_description: description('answer') }).strict().safeParse(await c.req.json().catch(() => null));
  if (!body.success || !id.safeParse(c.req.param('sessionId')).success) return c.json({ error: 'Invalid request' }, 400);
  const a = await actor(c.env, c.req.raw.headers, body.data.device_id);
  if (!a || a.role !== 'parent') return c.json({ error: 'Unauthorized' }, 401);
  const sid = c.req.param('sessionId');
  const session = await c.env.DB.prepare(`UPDATE rtc_sessions SET state='BUSY'
    WHERE id=? AND device_id=? AND parent_id=? AND role='subscriber' AND owner_session_id=? AND state='AWAITING_ANSWER' AND expires_at>?
    AND EXISTS (SELECT 1 FROM devices WHERE id=? AND parent_id=? AND revoked_at IS NULL)
    RETURNING id,mid,publisher_id`)
    .bind(sid, a.deviceId, a.parentId, a.sessionId ?? '', Date.now(), a.deviceId, a.parentId)
    .first<{ id: string; mid: string | null; publisher_id: string | null }>();
  if (!session) return c.json({ error: 'Session is not available' }, 409);
  try {
    await answerOffer(c.env, session.id, body.data.session_description as { type: 'answer'; sdp: string });
    const updated = await c.env.DB.prepare(`UPDATE rtc_sessions SET state='READY' WHERE id=? AND state='BUSY' AND expires_at>?
      AND EXISTS (SELECT 1 FROM devices WHERE id=? AND parent_id=? AND revoked_at IS NULL)
      AND EXISTS (SELECT 1 FROM rtc_sessions WHERE id=? AND device_id=? AND parent_id=? AND state='READY' AND expires_at>?)`)
      .bind(session.id, Date.now(), a.deviceId, a.parentId, session.publisher_id, a.deviceId, a.parentId, Date.now()).run();
    if (!updated.meta.changes) {
      if (session.mid) await closeLateTrack(c.env, session.id, session.mid);
      return c.json({ error: 'Session authorization changed' }, 409);
    }
    return c.json({ ok: true });
  } catch (err) {
    await failSession(c.env, session.id);
    const code = err instanceof RealtimeError ? err.code : undefined;
    return c.json({ error: `Realtime provider unavailable${code ? ` (${code})` : ''}; create a new session`, ...(code ? { code } : {}) }, 502);
  }
});
rtc.delete('/sessions/:sessionId', async c => {
  const body = deviceBody.safeParse(await c.req.json().catch(() => null));
  if (!body.success || !id.safeParse(c.req.param('sessionId')).success) return c.json({ error: 'Invalid request' }, 400);
  const a = await actor(c.env, c.req.raw.headers, body.data.device_id);
  if (!a) return c.json({ error: 'Unauthorized' }, 401);
  const session = await ownedSession(c.env, a, c.req.param('sessionId'));
  if (!session) return c.json({ error: 'Not found' }, 404);
  await c.env.DB.prepare("UPDATE rtc_sessions SET state='CLOSED' WHERE id=? AND device_id=? AND parent_id=?")
    .bind(session.id, a.deviceId, a.parentId).run();
  if (session.mid && !session.provider_closed_at) {
    try {
      await closeTrack(c.env, session.id, session.mid);
      await c.env.DB.prepare('UPDATE rtc_sessions SET provider_closed_at=? WHERE id=? AND mid=?').bind(Date.now(), session.id, session.mid).run();
    }
    catch { return c.json({ error: 'Local session closed; provider closure failed, retry' }, 502); }
  }
  return c.json({ ok: true });
});
export default rtc;

/** Revoke all known media tracks. In-flight provider calls may have uncertain
 * outcomes; callers must treat failures as requiring provider-side inspection. */
export async function revokeDeviceStreams(env: Env, deviceId: string, parentId: string): Promise<void> {
  const sessions = await env.DB.prepare(`UPDATE rtc_sessions SET state='CLOSED'
    WHERE device_id=? AND parent_id=? AND (state != 'CLOSED' OR (mid IS NOT NULL AND provider_closed_at IS NULL))
    RETURNING id,mid,provider_closed_at`)
    .bind(deviceId, parentId).all<{ id: string; mid: string | null; provider_closed_at: number | null }>();
  let failed = false;
  for (const session of sessions.results) if (session.mid && !session.provider_closed_at) {
    try {
      await closeTrack(env, session.id, session.mid);
      await env.DB.prepare('UPDATE rtc_sessions SET provider_closed_at=? WHERE id=? AND mid=?')
        .bind(Date.now(), session.id, session.mid).run();
    } catch { failed = true; }
  }
  if (failed) throw new Error('Realtime provider closure failed');
}
