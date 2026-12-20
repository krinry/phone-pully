import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { requireDevice, type DeviceEnv } from '../middleware/device';
import { haversineMeters } from './features';

const id = z.string().min(1).max(256);
const timestamp = z.number().int().min(0).max(8640000000000000);
const short = z.string().max(256);
const call = z.object({ source_id: id, number: short, contact_name: short.nullable().optional(),
  call_type: z.enum(['INCOMING', 'OUTGOING', 'MISSED']), duration_sec: z.number().int().nonnegative().max(604800), occurred_at: timestamp }).strict();
const message = z.object({ source_id: id, channel: z.enum(['SMS', 'WHATSAPP', 'INSTAGRAM', 'NOTIFICATION']),
  sender: short, body: z.string().max(16384), occurred_at: timestamp, can_reply: z.boolean().optional() }).strict();
const historyItem = z.object({ source_id: id, browser_pkg: id, domain: short, url: z.string().max(1024),
  title: short.nullable().optional(), visited_at: timestamp }).strict();
const contact = z.object({ source_id: id, name: short, phone: short, is_starred: z.boolean(), updated_at: timestamp }).strict();
const location = z.object({ source_id: id, latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180),
  accuracy: z.number().nonnegative().nullable().optional(), speed: z.number().nonnegative().nullable().optional(), recorded_at: timestamp }).strict();
const usage = z.object({ day_key: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), package_name: id, app_name: short,
  minutes_used: z.number().int().min(0).max(1440) }).strict();
const app = z.object({ package_name: id, app_name: short, category: short.default('Other'),
  used_today_min: z.number().int().min(0).max(1440).default(0), updated_at: timestamp }).strict();
const media = z.object({ source_id: id, title: short, media_type: z.enum(['IMAGE', 'VIDEO']),
  mime_type: z.enum(['image/jpeg', 'image/png', 'image/webp', 'video/mp4', 'video/webm']),
  size_bytes: z.number().int().min(1).max(2147483648), captured_at: timestamp }).strict()
  .refine(x => x.media_type === (x.mime_type.startsWith('image/') ? 'IMAGE' : 'VIDEO'));
const sim = z.object({ sub_id: z.number().int().min(0).max(1000), slot_index: z.number().int().min(0).max(10),
  display_name: short.nullable().optional(), carrier_name: short.nullable().optional(), phone_number: short.nullable().optional() }).strict();
const batch = z.object({ calls: z.array(call).max(100).default([]), messages: z.array(message).max(100).default([]),
  contacts: z.array(contact).max(100).default([]), locations: z.array(location).max(100).default([]),
  usage: z.array(usage).max(100).default([]), media: z.array(media).max(100).default([]), apps: z.array(app).max(100).default([]),
  sims: z.array(sim).max(10).default([]),
  browser_history: z.array(historyItem).max(100).default([]) }).strict();
const sync = new Hono<DeviceEnv>();
sync.use('*', bodyLimit({ maxSize: 1024 * 1024, onError: c => c.json({ error: 'Request too large' }, 413) }));
sync.use('*', requireDevice);
sync.post('/batch', async c => {
  const parsed = batch.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'Invalid batch' }, 400);
  const { id: device, parent_id: parent } = c.get('device');
  const statements: D1PreparedStatement[] = [];
  for (const x of parsed.data.calls) statements.push(c.env.DB.prepare(`INSERT INTO call_logs
    (device_id, parent_id, source_id, number, contact_name, call_type, duration_sec, occurred_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(device_id, source_id) DO UPDATE SET number=excluded.number, contact_name=excluded.contact_name,
    call_type=excluded.call_type, duration_sec=excluded.duration_sec, occurred_at=excluded.occurred_at`)
    .bind(device, parent, x.source_id, x.number, x.contact_name ?? null, x.call_type, x.duration_sec, x.occurred_at));
  for (const x of parsed.data.messages) statements.push(c.env.DB.prepare(`INSERT INTO messages
    (device_id, parent_id, source_id, channel, sender, body, occurred_at, can_reply) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(device_id, source_id) DO UPDATE SET channel=excluded.channel, sender=excluded.sender,
    body=excluded.body, occurred_at=excluded.occurred_at, can_reply=MAX(messages.can_reply, excluded.can_reply)`)
    .bind(device, parent, x.source_id, x.channel, x.sender, x.body, x.occurred_at, x.can_reply ? 1 : 0));
  for (const x of parsed.data.browser_history) statements.push(c.env.DB.prepare(`INSERT INTO browser_history
    (device_id, parent_id, source_id, browser_pkg, domain, url, title, visited_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(device_id, source_id) DO UPDATE SET domain=excluded.domain, url=excluded.url,
    title=excluded.title, visited_at=excluded.visited_at`)
    .bind(device, parent, x.source_id, x.browser_pkg, x.domain, x.url, x.title ?? null, x.visited_at));
  for (const x of parsed.data.contacts) statements.push(c.env.DB.prepare(`INSERT INTO contacts
    (device_id, parent_id, source_id, name, phone, is_starred, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(device_id, source_id) DO UPDATE SET name=excluded.name, phone=excluded.phone,
    is_starred=excluded.is_starred, updated_at=excluded.updated_at WHERE excluded.updated_at >= contacts.updated_at`)
    .bind(device, parent, x.source_id, x.name, x.phone, Number(x.is_starred), x.updated_at));
  for (const x of parsed.data.locations) statements.push(c.env.DB.prepare(`INSERT INTO location_points
    (device_id, parent_id, source_id, latitude, longitude, accuracy, speed, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(device_id, source_id) DO UPDATE SET latitude=excluded.latitude, longitude=excluded.longitude,
    accuracy=excluded.accuracy, speed=excluded.speed, recorded_at=excluded.recorded_at`)
    .bind(device, parent, x.source_id, x.latitude, x.longitude, x.accuracy ?? null, x.speed ?? null, x.recorded_at));
  for (const x of parsed.data.usage) statements.push(c.env.DB.prepare(`INSERT INTO app_usage_daily
    (device_id, parent_id, day_key, package_name, app_name, minutes_used) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(device_id, day_key, package_name) DO UPDATE SET app_name=excluded.app_name, minutes_used=excluded.minutes_used`)
    .bind(device, parent, x.day_key, x.package_name, x.app_name, x.minutes_used));
  for (const x of parsed.data.apps) statements.push(c.env.DB.prepare(`INSERT INTO app_rules
    (device_id, parent_id, package_name, app_name, category, used_today_min, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(device_id, package_name) DO UPDATE SET app_name=excluded.app_name,category=excluded.category,
    used_today_min=excluded.used_today_min,updated_at=excluded.updated_at`)
    .bind(device, parent, x.package_name, x.app_name, x.category, x.used_today_min, x.updated_at));
  for (const x of parsed.data.media) statements.push(c.env.DB.prepare(`INSERT INTO media_items
    (device_id, parent_id, source_id, title, media_type, mime_type, size_bytes, captured_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(device_id, source_id) DO UPDATE SET title=excluded.title, captured_at=excluded.captured_at`)
    .bind(device, parent, x.source_id, x.title, x.media_type, x.mime_type, x.size_bytes, x.captured_at));
  for (const x of parsed.data.sims) statements.push(c.env.DB.prepare(`INSERT INTO sim_cards
    (device_id, sub_id, parent_id, slot_index, display_name, carrier_name, phone_number) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(device_id, sub_id) DO UPDATE SET slot_index=excluded.slot_index, display_name=excluded.display_name,
    carrier_name=excluded.carrier_name, phone_number=excluded.phone_number`)
    .bind(device, x.sub_id, parent, x.slot_index, x.display_name ?? null, x.carrier_name ?? null, x.phone_number ?? null));
  if (statements.length) await c.env.DB.batch(statements);
  if (parsed.data.locations.length) {
    const newest = [...parsed.data.locations].sort((a, b) => b.recorded_at - a.recorded_at)[0];
    const { results: fences } = await c.env.DB.prepare(
      'SELECT id, name, latitude, longitude, radius_m, last_state FROM geofences WHERE device_id=? AND parent_id=?'
    ).bind(device, parent).all<{ id: string; name: string; latitude: number; longitude: number; radius_m: number; last_state: string }>();
    const geoStmts: D1PreparedStatement[] = [];
    const alerts: { fence: string; event: string; ts: number }[] = [];
    for (const f of fences) {
      const dist = haversineMeters(newest.latitude, newest.longitude, f.latitude, f.longitude);
      const nextState = dist <= f.radius_m ? 'INSIDE' : 'OUTSIDE';
      if (f.last_state === nextState) continue;
      geoStmts.push(c.env.DB.prepare('UPDATE geofences SET last_state=? WHERE id=? AND device_id=? AND parent_id=?')
        .bind(nextState, f.id, device, parent));
      if (f.last_state !== 'UNKNOWN') {
        const eventType = nextState === 'INSIDE' ? 'ENTER' : 'EXIT';
        geoStmts.push(c.env.DB.prepare(`INSERT INTO geofence_events
          (id, geofence_id, device_id, parent_id, geofence_name, event_type, latitude, longitude, occurred_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .bind(crypto.randomUUID(), f.id, device, parent, f.name, eventType, newest.latitude, newest.longitude, newest.recorded_at));
        alerts.push({ fence: f.name, event: eventType, ts: newest.recorded_at });
      }
    }
    if (geoStmts.length) await c.env.DB.batch(geoStmts);
    if (alerts.length) {
      try {
        const stub = c.env.DEVICE_HUB.get(c.env.DEVICE_HUB.idFromName(device));
        c.executionCtx.waitUntil(stub.fetch(new Request('https://device-hub.internal/broadcast', {
          method: 'POST',
          headers: { 'x-internal-device-id': device, 'x-internal-parent-id': parent },
          body: JSON.stringify({ type: 'geofence_alert', alerts }),
        })).catch(() => {}));
      } catch { /* non-fatal */ }
    }
  }
  return c.json({ accepted: statements.length });
});
export default sync;
