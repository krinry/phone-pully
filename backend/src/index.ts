import { Hono } from 'hono';
import { auth } from './auth';
import type { Env } from './env';
import { requireDevice, type DeviceEnv } from './middleware/device';
import { rateLimit } from './middleware/rateLimit';
import pairing from './routes/pairing';
import sync from './routes/sync';
import telemetry from './routes/telemetry';
import websocket from './routes/websocket';
import commands from './routes/commands';
import { deviceMediaRoutes, parentMediaRoutes } from './routes/media';
import rtc, { revokeDeviceStreams } from './routes/rtc';
import { parentApps, parentPolicies, devicePolicies } from './routes/apps';
import { geofences, blockedDomains, browserHistory } from './routes/features';
export { DeviceHubDO } from './do/DeviceHubDO';
import { pruneMedia, pruneTelemetry } from './services/retention';
import { pruneRtcSessions } from './services/rtc-retention';

const app = new Hono<{ Bindings: Env }>();
app.on(['GET', 'POST'], '/api/auth/*', c => auth(c.env).handler(c.req.raw));
app.get('/api/health', c => c.json({ status: 'ok', service: 'phone-pully' }));
app.use('/api/pairing/*', rateLimit(20, 60_000, 'pairing'));
app.route('/api/pairing', pairing);
app.route('/ws', websocket);
app.route('/api/sync', sync);
app.route('/api/rtc', rtc);
app.route('/api/device', devicePolicies);
app.route('/api/devices/:id/apps', parentApps);
app.route('/api/devices/:id/policies', parentPolicies);
app.route('/api/devices/:id/geofences', geofences);
app.route('/api/devices/:id/blocked-domains', blockedDomains);
app.route('/api/devices/:id/browser-history', browserHistory);
app.route('/api/media', deviceMediaRoutes);
app.route('/api/devices/:id/media', parentMediaRoutes);
app.use('/api/devices/:id/commands', rateLimit(60, 60_000, 'commands'));
app.route('/api/devices/:id/commands', commands);
app.get('/api/devices/:id/snapshot', async c => {
  const session = await auth(c.env).api.getSession({ headers: c.req.raw.headers });
  if (!session) return c.json({ error: 'Unauthorized' }, 401);
  const id = c.req.param('id');
  const device = await c.env.DB.prepare('SELECT id FROM devices WHERE id=? AND parent_id=? AND revoked_at IS NULL')
    .bind(id, session.user.id).first();
  if (!device) return c.json({ error: 'Not found' }, 404);
  const obj = await c.env.MEDIA_BUCKET.get(`snapshots/${id}/latest.jpg`);
  if (!obj) return c.json({ error: 'No snapshot captured yet' }, 404);
  c.header('Content-Type', 'image/jpeg');
  c.header('Cache-Control', 'no-store');
  if (obj.uploaded) c.header('X-Snapshot-At', String(obj.uploaded.getTime()));
  return new Response(obj.body, { headers: c.res.headers });
});
app.get('/api/devices', async c => {
  const session = await auth(c.env).api.getSession({ headers: c.req.raw.headers });
  if (!session) return c.json({ error: 'Unauthorized' }, 401);
  const { results } = await c.env.DB.prepare(`SELECT id, child_name, model, android_version,
    is_online, last_seen, battery_level, is_charging, network_type, current_app, enrolled_at,
    storage_free_mb, storage_total_mb, ram_free_mb, ram_total_mb, wifi_ssid, ringer_mode
    FROM devices WHERE parent_id = ? AND revoked_at IS NULL ORDER BY enrolled_at DESC`)
    .bind(session.user.id).all();
  c.header('Cache-Control', 'no-store');
  return c.json({ devices: results });
});
app.get('/api/devices/:id', async c => {
  const session = await auth(c.env).api.getSession({ headers: c.req.raw.headers });
  if (!session) return c.json({ error: 'Unauthorized' }, 401);
  const id = c.req.param('id');
  const device = await c.env.DB.prepare(`SELECT id, child_name, model, android_version, app_version,
    is_online, last_seen, battery_level, is_charging, network_type, current_app, screen_time_today_min, enrolled_at,
    storage_free_mb, storage_total_mb, ram_free_mb, ram_total_mb, wifi_ssid, ringer_mode
    FROM devices WHERE id=? AND parent_id=? AND revoked_at IS NULL`).bind(id, session.user.id).first();
  if (!device) return c.json({ error: 'Not found' }, 404);
  const [policies, sims] = await Promise.all([
    c.env.DB.prepare('SELECT device_locked, lock_message, camera_disabled, safe_search_enforced, version, updated_at FROM device_policies WHERE device_id=? AND parent_id=?')
      .bind(id, session.user.id).first(),
    c.env.DB.prepare('SELECT sub_id, slot_index, display_name, carrier_name, phone_number FROM sim_cards WHERE device_id=? AND parent_id=? ORDER BY slot_index')
      .bind(id, session.user.id).all(),
  ]);
  c.header('Cache-Control', 'no-store');
  return c.json({ device, policies, sims: sims.results });
});
app.delete('/api/devices/:id', async c => {
  if (c.req.header('Origin') !== new URL(c.env.BETTER_AUTH_URL).origin) return c.json({ error: 'Invalid origin' }, 403);
  const session = await auth(c.env).api.getSession({ headers: c.req.raw.headers });
  if (!session) return c.json({ error: 'Unauthorized' }, 401);
  const id = c.req.param('id');
  // Retain the row for audit; retrying is safe if DO notification fails.
  const existing = await c.env.DB.prepare('SELECT id FROM devices WHERE id=? AND parent_id=?')
    .bind(id, session.user.id).first();
  if (!existing) return c.json({ error: 'Not found' }, 404);
  await c.env.DB.prepare('UPDATE devices SET revoked_at=COALESCE(revoked_at, ?), is_online=0 WHERE id=? AND parent_id=?')
    .bind(Date.now(), id, session.user.id).run();
  try {
    const stub = c.env.DEVICE_HUB.get(c.env.DEVICE_HUB.idFromName(id));
    const response = await stub.fetch(new Request('https://device-hub.internal/revoke', { method: 'POST',
      headers: { 'x-internal-device-id': id, 'x-internal-parent-id': session.user.id } }));
    if (!response.ok) throw new Error('Device hub notification failed');
    await revokeDeviceStreams(c.env, id, session.user.id);
  } catch {
    return c.json({ error: 'Revoked, but closing live connections or media failed; provider inspection may be required' }, 503);
  }
  return c.body(null, 204);
});
app.route('/api/devices/:id', telemetry);
const deviceRoutes = new Hono<DeviceEnv>();
deviceRoutes.use('*', requireDevice);
deviceRoutes.get('/me', c => {
  c.header('Cache-Control', 'no-store');
  return c.json({ device_id: c.get('device').id });
});
deviceRoutes.put('/snapshot', async c => {
  const device = c.get('device');
  const contentType = c.req.header('Content-Type') ?? '';
  if (!contentType.startsWith('image/jpeg')) return c.json({ error: 'Expected image/jpeg' }, 400);
  const body = await c.req.arrayBuffer();
  if (body.byteLength < 1 || body.byteLength > 512 * 1024) return c.json({ error: 'Snapshot must be <= 512 KiB' }, 413);
  const capturedAt = Date.now();
  await c.env.MEDIA_BUCKET.put(`snapshots/${device.id}/latest.jpg`, body, {
    httpMetadata: { contentType: 'image/jpeg' },
  });
  try {
    const stub = c.env.DEVICE_HUB.get(c.env.DEVICE_HUB.idFromName(device.id));
    c.executionCtx.waitUntil(stub.fetch(new Request('https://device-hub.internal/broadcast', {
      method: 'POST',
      headers: { 'x-internal-device-id': device.id, 'x-internal-parent-id': device.parent_id },
      body: JSON.stringify({ type: 'snapshot_updated', ts: capturedAt }),
    })).catch(() => {}));
  } catch { /* non-fatal */ }
  c.header('Cache-Control', 'no-store');
  return c.json({ ok: true, size_bytes: body.byteLength, captured_at: capturedAt });
});
app.route('/api/device', deviceRoutes);
export default {
  fetch: app.fetch,
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    const now = Date.now();
    ctx.waitUntil(Promise.all([pruneTelemetry(env.DB, now), pruneMedia(env.DB, env.MEDIA_BUCKET, now), pruneRtcSessions(env, now)]));
  },
};
