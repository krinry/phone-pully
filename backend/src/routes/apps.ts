import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { auth } from '../auth';
import type { Env } from '../env';
import { requireDevice, type DeviceEnv } from '../middleware/device';

const PARENT = new Hono<{ Bindings: Env }>();
PARENT.use('*', bodyLimit({ maxSize: 2048, onError: c => c.json({ error: 'Request too large' }, 413) }));
PARENT.get('/', async c => {
  const session = await auth(c.env).api.getSession({ headers: c.req.raw.headers });
  if (!session) return c.json({ error: 'Unauthorized' }, 401);
  const id = c.req.param('id');
  const device = await c.env.DB.prepare('SELECT id FROM devices WHERE id=? AND parent_id=? AND revoked_at IS NULL').bind(id, session.user.id).first();
  if (!device) return c.json({ error: 'Not found' }, 404);
  const cursor = c.req.query('cursor') ?? '';
  if (cursor.length > 256) return c.json({ error: 'Invalid cursor' }, 400);
  const rows = await c.env.DB.prepare(`SELECT package_name,app_name,category,blocked,daily_limit_min,used_today_min,updated_at
    FROM app_rules WHERE device_id=? AND parent_id=? AND package_name>? ORDER BY package_name LIMIT 101`)
    .bind(id, session.user.id, cursor).all<{ package_name: string }>();
  const items = rows.results.slice(0, 100);
  c.header('Cache-Control', 'no-store');
  return c.json({ items, next_cursor: rows.results.length > 100 ? items[items.length - 1].package_name : null });
});
const patch = z.object({ blocked: z.boolean().optional(), daily_limit_min: z.number().int().min(0).max(1440).optional() }).strict()
  .refine(x => x.blocked !== undefined || x.daily_limit_min !== undefined);
PARENT.patch('/:packageName', async c => {
  if (c.req.header('Origin') !== new URL(c.env.BETTER_AUTH_URL).origin) return c.json({ error: 'Invalid origin' }, 403);
  const session = await auth(c.env).api.getSession({ headers: c.req.raw.headers });
  if (!session) return c.json({ error: 'Unauthorized' }, 401);
  const parsed = patch.safeParse(await c.req.json().catch(() => null));
  const packageName = c.req.param('packageName'); const deviceId = c.req.param('id');
  if (!parsed.success || !deviceId || !packageName || packageName.length > 256) return c.json({ error: 'Invalid request' }, 400);
  const parent = session.user.id, now = Date.now();
  const result = await c.env.DB.batch([
    c.env.DB.prepare(`UPDATE app_rules SET blocked=COALESCE(?,blocked),daily_limit_min=COALESCE(?,daily_limit_min),updated_at=?
      WHERE device_id=? AND parent_id=? AND package_name=? AND EXISTS (SELECT 1 FROM devices WHERE id=? AND parent_id=? AND revoked_at IS NULL)`)
      .bind(parsed.data.blocked === undefined ? null : Number(parsed.data.blocked), parsed.data.daily_limit_min ?? null, now,
        deviceId, parent, packageName, deviceId, parent),
    c.env.DB.prepare(`INSERT INTO device_policies (device_id,parent_id,updated_at)
      SELECT ?,?,? WHERE EXISTS (SELECT 1 FROM app_rules a JOIN devices d ON d.id=a.device_id AND d.parent_id=a.parent_id
        WHERE a.device_id=? AND a.parent_id=? AND a.package_name=? AND d.revoked_at IS NULL)
      ON CONFLICT(device_id) DO UPDATE SET version=device_policies.version+1,updated_at=excluded.updated_at`)
      .bind(deviceId, parent, now, deviceId, parent, packageName),
  ]);
  if (!result[0].meta.changes) return c.json({ error: 'Not found' }, 404);
  const policy = await c.env.DB.prepare('SELECT version FROM device_policies WHERE device_id=? AND parent_id=?')
    .bind(deviceId, parent).first<{ version: number }>();
  if (!policy) return c.json({ error: 'Policy update failed' }, 500);
  try {
    const stub = c.env.DEVICE_HUB.get(c.env.DEVICE_HUB.idFromName(deviceId));
    await stub.fetch(new Request('https://device-hub.internal/policy', { method: 'POST',
      headers: { 'x-internal-device-id': deviceId, 'x-internal-parent-id': parent } }));
  } catch { /* policy remains durable; agent must refresh it on reconnect */ }
  c.header('Cache-Control', 'no-store');
  return c.json({ ok: true, version: policy.version });
});
const DEVICE = new Hono<DeviceEnv>();
DEVICE.use('*', requireDevice);
DEVICE.get('/policies', async c => {
  const device = c.get('device');
  const [policy, rules, domains] = await c.env.DB.batch([
    c.env.DB.prepare('SELECT device_locked,lock_message,camera_disabled,safe_search_enforced,version,updated_at FROM device_policies WHERE device_id=? AND parent_id=?').bind(device.id, device.parent_id),
    c.env.DB.prepare('SELECT package_name,blocked,daily_limit_min FROM app_rules WHERE device_id=? AND parent_id=? ORDER BY package_name LIMIT 5000').bind(device.id, device.parent_id),
    c.env.DB.prepare('SELECT domain FROM blocked_domains WHERE device_id=? AND parent_id=? ORDER BY domain LIMIT 500').bind(device.id, device.parent_id),
  ]);
  c.header('Cache-Control', 'no-store');
  return c.json({ policy: policy.results[0] ?? null, app_rules: rules.results, blocked_domains: (domains.results as { domain: string }[]).map(d => d.domain) });
});
const policyPatch = z.object({
  device_locked: z.boolean().optional(),
  lock_message: z.string().trim().max(240).optional(),
  camera_disabled: z.boolean().optional(),
  safe_search_enforced: z.boolean().optional(),
}).strict().refine(x =>
  x.device_locked !== undefined || x.lock_message !== undefined ||
  x.camera_disabled !== undefined || x.safe_search_enforced !== undefined
);
const PARENT_POLICIES = new Hono<{ Bindings: Env }>();
PARENT_POLICIES.use('*', bodyLimit({ maxSize: 2048, onError: c => c.json({ error: 'Request too large' }, 413) }));
PARENT_POLICIES.patch('/', async c => {
  if (c.req.header('Origin') !== new URL(c.env.BETTER_AUTH_URL).origin) return c.json({ error: 'Invalid origin' }, 403);
  const session = await auth(c.env).api.getSession({ headers: c.req.raw.headers });
  if (!session) return c.json({ error: 'Unauthorized' }, 401);
  const parsed = policyPatch.safeParse(await c.req.json().catch(() => null));
  const deviceId = c.req.param('id');
  if (!parsed.success || !deviceId) return c.json({ error: 'Invalid request' }, 400);
  const parent = session.user.id, now = Date.now(), d = parsed.data;
  const result = await c.env.DB.prepare(`INSERT INTO device_policies
    (device_id,parent_id,device_locked,lock_message,camera_disabled,safe_search_enforced,version,updated_at)
    SELECT ?,?,?,?,?,?,1,? WHERE EXISTS (SELECT 1 FROM devices WHERE id=? AND parent_id=? AND revoked_at IS NULL)
    ON CONFLICT(device_id) DO UPDATE SET
      device_locked=COALESCE(?,device_policies.device_locked),
      lock_message=COALESCE(?,device_policies.lock_message),
      camera_disabled=COALESCE(?,device_policies.camera_disabled),
      safe_search_enforced=COALESCE(?,device_policies.safe_search_enforced),
      version=device_policies.version+1,
      updated_at=excluded.updated_at`)
    .bind(
      deviceId, parent,
      d.device_locked === undefined ? 0 : Number(d.device_locked),
      d.lock_message ?? '',
      d.camera_disabled === undefined ? 0 : Number(d.camera_disabled),
      d.safe_search_enforced === undefined ? 1 : Number(d.safe_search_enforced),
      now, deviceId, parent,
      d.device_locked === undefined ? null : Number(d.device_locked),
      d.lock_message ?? null,
      d.camera_disabled === undefined ? null : Number(d.camera_disabled),
      d.safe_search_enforced === undefined ? null : Number(d.safe_search_enforced),
    ).run();
  if (!result.meta.changes) return c.json({ error: 'Not found' }, 404);
  const policy = await c.env.DB.prepare('SELECT device_locked,lock_message,camera_disabled,safe_search_enforced,version,updated_at FROM device_policies WHERE device_id=? AND parent_id=?')
    .bind(deviceId, parent).first<{ version: number }>();
  if (!policy) return c.json({ error: 'Policy update failed' }, 500);
  try {
    const stub = c.env.DEVICE_HUB.get(c.env.DEVICE_HUB.idFromName(deviceId));
    await stub.fetch(new Request('https://device-hub.internal/policy', { method: 'POST',
      headers: { 'x-internal-device-id': deviceId, 'x-internal-parent-id': parent } }));
  } catch { /* policy remains durable; agent must refresh it on reconnect */ }
  c.header('Cache-Control', 'no-store');
  return c.json({ ok: true, policy });
});
export { PARENT as parentApps, PARENT_POLICIES as parentPolicies, DEVICE as devicePolicies };
