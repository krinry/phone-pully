import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { auth } from '../auth';
import type { Env } from '../env';

const geofenceSchema = z.object({
  name: z.string().trim().min(1).max(60),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  radius_m: z.number().int().min(50).max(10000).default(200),
}).strict();

const domainSchema = z.object({
  domain: z.string().trim().min(3).max(253)
    .transform(d => d.toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/^www\./, ''))
    .refine(d => /^[a-z0-9.-]+\.[a-z]{2,}$/.test(d), 'Invalid domain'),
}).strict();

type ParentEnv = { Bindings: Env; Variables: { parentId: string; deviceId: string } };

function withParentDevice() {
  const router = new Hono<ParentEnv>();
  router.use('*', bodyLimit({ maxSize: 4096, onError: c => c.json({ error: 'Request too large' }, 413) }));
  router.use('*', async (c, next) => {
    const session = await auth(c.env).api.getSession({ headers: c.req.raw.headers });
    if (!session) return c.json({ error: 'Unauthorized' }, 401);
    const deviceId = c.req.param('id');
    if (!deviceId) return c.json({ error: 'Not found' }, 404);
    const device = await c.env.DB.prepare('SELECT id FROM devices WHERE id=? AND parent_id=? AND revoked_at IS NULL')
      .bind(deviceId, session.user.id).first();
    if (!device) return c.json({ error: 'Not found' }, 404);
    c.set('parentId', session.user.id);
    c.set('deviceId', deviceId);
    c.header('Cache-Control', 'no-store');
    await next();
  });
  return router;
}

export const geofences = withParentDevice();
geofences.get('/', async c => {
  const [fences, events] = await c.env.DB.batch([
    c.env.DB.prepare(`SELECT id, name, latitude, longitude, radius_m, last_state, created_at
      FROM geofences WHERE device_id=? AND parent_id=? ORDER BY created_at DESC LIMIT 50`)
      .bind(c.get('deviceId'), c.get('parentId')),
    c.env.DB.prepare(`SELECT id, geofence_id, geofence_name, event_type, latitude, longitude, occurred_at
      FROM geofence_events WHERE device_id=? AND parent_id=? ORDER BY occurred_at DESC LIMIT 40`)
      .bind(c.get('deviceId'), c.get('parentId')),
  ]);
  return c.json({ fences: fences.results, events: events.results });
});
geofences.post('/', async c => {
  if (c.req.header('Origin') !== new URL(c.env.BETTER_AUTH_URL).origin) return c.json({ error: 'Invalid origin' }, 403);
  const parsed = geofenceSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'Invalid geofence' }, 400);
  const id = crypto.randomUUID();
  const now = Date.now();
  await c.env.DB.prepare(`INSERT INTO geofences (id, device_id, parent_id, name, latitude, longitude, radius_m, last_state, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'UNKNOWN', ?)`)
    .bind(id, c.get('deviceId'), c.get('parentId'), parsed.data.name, parsed.data.latitude, parsed.data.longitude, parsed.data.radius_m, now)
    .run();
  return c.json({ id, ...parsed.data, last_state: 'UNKNOWN', created_at: now }, 201);
});
geofences.delete('/:fenceId', async c => {
  if (c.req.header('Origin') !== new URL(c.env.BETTER_AUTH_URL).origin) return c.json({ error: 'Invalid origin' }, 403);
  const fenceId = c.req.param('fenceId');
  const res = await c.env.DB.prepare('DELETE FROM geofences WHERE id=? AND device_id=? AND parent_id=?')
    .bind(fenceId, c.get('deviceId'), c.get('parentId')).run();
  if (!res.meta.changes) return c.json({ error: 'Not found' }, 404);
  return c.body(null, 204);
});

export const blockedDomains = withParentDevice();
blockedDomains.get('/', async c => {
  const { results } = await c.env.DB.prepare(
    'SELECT domain, created_at FROM blocked_domains WHERE device_id=? AND parent_id=? ORDER BY domain LIMIT 500'
  ).bind(c.get('deviceId'), c.get('parentId')).all();
  return c.json({ items: results });
});
blockedDomains.post('/', async c => {
  if (c.req.header('Origin') !== new URL(c.env.BETTER_AUTH_URL).origin) return c.json({ error: 'Invalid origin' }, 403);
  const parsed = domainSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'Invalid domain (e.g. example.com)' }, 400);
  const now = Date.now();
  const deviceId = c.get('deviceId');
  const parentId = c.get('parentId');
  await c.env.DB.batch([
    c.env.DB.prepare(`INSERT INTO blocked_domains (device_id, domain, parent_id, created_at)
      VALUES (?, ?, ?, ?) ON CONFLICT(device_id, domain) DO NOTHING`)
      .bind(deviceId, parsed.data.domain, parentId, now),
    c.env.DB.prepare(`INSERT INTO device_policies (device_id, parent_id, updated_at)
      VALUES (?, ?, ?) ON CONFLICT(device_id) DO UPDATE SET version=device_policies.version+1, updated_at=excluded.updated_at`)
      .bind(deviceId, parentId, now),
  ]);
  try {
    const stub = c.env.DEVICE_HUB.get(c.env.DEVICE_HUB.idFromName(deviceId));
    await stub.fetch(new Request('https://device-hub.internal/policy', {
      method: 'POST',
      headers: { 'x-internal-device-id': deviceId, 'x-internal-parent-id': parentId },
    }));
  } catch { /* synced on reconnect */ }
  return c.json({ domain: parsed.data.domain, created_at: now }, 201);
});
blockedDomains.delete('/:domain', async c => {
  if (c.req.header('Origin') !== new URL(c.env.BETTER_AUTH_URL).origin) return c.json({ error: 'Invalid origin' }, 403);
  const raw = decodeURIComponent(c.req.param('domain')).toLowerCase();
  const deviceId = c.get('deviceId');
  const parentId = c.get('parentId');
  const now = Date.now();
  const res = await c.env.DB.prepare('DELETE FROM blocked_domains WHERE device_id=? AND parent_id=? AND domain=?')
    .bind(deviceId, parentId, raw).run();
  if (!res.meta.changes) return c.json({ error: 'Not found' }, 404);
  await c.env.DB.prepare(`INSERT INTO device_policies (device_id, parent_id, updated_at)
    VALUES (?, ?, ?) ON CONFLICT(device_id) DO UPDATE SET version=device_policies.version+1, updated_at=excluded.updated_at`)
    .bind(deviceId, parentId, now).run();
  try {
    const stub = c.env.DEVICE_HUB.get(c.env.DEVICE_HUB.idFromName(deviceId));
    await stub.fetch(new Request('https://device-hub.internal/policy', {
      method: 'POST',
      headers: { 'x-internal-device-id': deviceId, 'x-internal-parent-id': parentId },
    }));
  } catch { /* synced on reconnect */ }
  return c.body(null, 204);
});

export const browserHistory = withParentDevice();
browserHistory.get('/', async c => {
  const q = c.req.query('q')?.trim() ?? '';
  const binds: (string | number)[] = [c.get('deviceId'), c.get('parentId')];
  let where = '';
  if (q) {
    const pattern = `%${q.slice(0, 100).replace(/[\\%_]/g, '\\$&')}%`;
    where = " AND (domain LIKE ? ESCAPE '\\' OR url LIKE ? ESCAPE '\\' OR title LIKE ? ESCAPE '\\')";
    binds.push(pattern, pattern, pattern);
  }
  const { results } = await c.env.DB.prepare(
    `SELECT source_id, browser_pkg, domain, url, title, visited_at FROM browser_history
     WHERE device_id=? AND parent_id=? ${where} ORDER BY visited_at DESC LIMIT 150`
  ).bind(...binds).all();
  return c.json({ items: results });
});
browserHistory.delete('/', async c => {
  if (c.req.header('Origin') !== new URL(c.env.BETTER_AUTH_URL).origin) return c.json({ error: 'Invalid origin' }, 403);
  const res = await c.env.DB.prepare('DELETE FROM browser_history WHERE device_id=? AND parent_id=?')
    .bind(c.get('deviceId'), c.get('parentId')).run();
  return c.json({ deleted: res.meta.changes ?? 0 });
});

export function haversineMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371000;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}
