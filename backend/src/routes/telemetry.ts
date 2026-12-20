import { Hono } from 'hono';
import { createMiddleware } from 'hono/factory';
import { auth } from '../auth';
import type { Env } from '../env';

type ParentEnv = { Bindings: Env; Variables: { parentId: string; deviceId: string } };
const telemetry = new Hono<ParentEnv>();
telemetry.use('*', createMiddleware<ParentEnv>(async (c, next) => {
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
}));

type Cursor = { time: number; id: string };
function decodeCursor(value: string | undefined): Cursor | null | false {
  if (value === undefined) return null;
  if (value.length > 1024 || !/^[A-Za-z0-9_-]+$/.test(value)) return false;
  try {
    const bytes = Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), ch => ch.charCodeAt(0));
    const data = JSON.parse(new TextDecoder().decode(bytes));
    return Number.isSafeInteger(data.time) && data.time >= 0 && typeof data.id === 'string' && data.id.length <= 256 ? data : false;
  } catch { return false; }
}
function encodeCursor(value: Cursor): string {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// These SQL fragments are constants, never derived from a client input.
const streams = {
  calls: { table: 'call_logs', time: 'occurred_at', columns: 'source_id, number, contact_name, call_type, duration_sec, occurred_at' },
  messages: { table: 'messages', time: 'occurred_at', columns: 'source_id, channel, sender, body, occurred_at, can_reply' },
  contacts: { table: 'contacts', time: 'updated_at', columns: 'source_id, name, phone, is_starred, updated_at' },
  media: { table: 'media_items', time: 'captured_at', columns: "source_id, title, media_type, mime_type, size_bytes, captured_at, (thumb_r2_key IS NOT NULL) AS has_thumb, (full_r2_key IS NOT NULL AND full_expires_at > CAST(strftime('%s','now') AS INTEGER)*1000) AS has_full" },
} as const;
for (const [name, stream] of Object.entries(streams)) {
  telemetry.get(`/${name}`, async c => {
    const rawLimit = c.req.query('limit') ?? '50';
    if (!/^\d{1,3}$/.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > 100) return c.json({ error: 'Invalid limit' }, 400);
    const limit = Number(rawLimit);
    const cursor = decodeCursor(c.req.query('cursor'));
    if (cursor === false) return c.json({ error: 'Invalid cursor' }, 400);
    let where = '';
    const binds: (string | number)[] = [c.get('deviceId'), c.get('parentId')];
    if (cursor) {
      where += ` AND (${stream.time} < ? OR (${stream.time} = ? AND source_id < ?))`;
      binds.push(cursor.time, cursor.time, cursor.id);
    }
    if (name === 'messages' && c.req.query('channel')) {
      const channel = c.req.query('channel')!;
      if (channel === 'NOTIFICATIONS') {
        where += " AND channel IN ('WHATSAPP', 'INSTAGRAM', 'NOTIFICATION')";
      } else {
        if (!['SMS', 'WHATSAPP', 'INSTAGRAM', 'NOTIFICATION'].includes(channel)) return c.json({ error: 'Invalid channel' }, 400);
        where += ' AND channel = ?'; binds.push(channel);
      }
    }
    if (name === 'calls' && c.req.query('type')) {
      const callType = c.req.query('type')!;
      if (!['INCOMING', 'OUTGOING', 'MISSED'].includes(callType)) return c.json({ error: 'Invalid call type' }, 400);
      where += ' AND call_type = ?'; binds.push(callType);
    }
    if (name === 'media' && c.req.query('type')) {
      const type = c.req.query('type')!;
      if (!['IMAGE', 'VIDEO'].includes(type)) return c.json({ error: 'Invalid media type' }, 400);
      where += ' AND media_type = ?'; binds.push(type);
    }
    if (name === 'contacts' && c.req.query('q')) {
      const q = c.req.query('q')!;
      if (q.length > 100) return c.json({ error: 'Invalid search' }, 400);
      const pattern = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
      where += " AND (name LIKE ? ESCAPE '\\' OR phone LIKE ? ESCAPE '\\')"; binds.push(pattern, pattern);
    }
    binds.push(limit + 1);
    const { results } = await c.env.DB.prepare(`SELECT ${stream.columns} FROM ${stream.table}
      WHERE device_id = ? AND parent_id = ? ${where} ORDER BY ${stream.time} DESC, source_id DESC LIMIT ?`)
      .bind(...binds).all<Record<string, string | number | null>>();
    const hasMore = results.length > limit;
    const items = results.slice(0, limit);
    const last = items[items.length - 1];
    const next_cursor = hasMore && last ? encodeCursor({ time: Number(last[stream.time]), id: String(last.source_id) }) : null;
    return c.json({ items, next_cursor });
  });
}
telemetry.get('/location', async c => {
  const from = c.req.query('from') ?? '0';
  const to = c.req.query('to') ?? String(Date.now());
  if (!/^\d{1,16}$/.test(from) || !/^\d{1,16}$/.test(to) || Number(from) > Number(to)) return c.json({ error: 'Invalid range' }, 400);
  // Bounded to avoid unbounded result sets; newest points returned first.
  const { results } = await c.env.DB.prepare(`SELECT source_id, latitude, longitude, accuracy, speed, recorded_at FROM location_points
    WHERE device_id=? AND parent_id=? AND recorded_at BETWEEN ? AND ? ORDER BY recorded_at DESC, id DESC LIMIT 1000`)
    .bind(c.get('deviceId'), c.get('parentId'), Number(from), Number(to)).all();
  return c.json({ items: results });
});
telemetry.get('/usage', async c => {
  const day = c.req.query('day');
  if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return c.json({ error: 'Invalid day' }, 400);
  const { results } = await c.env.DB.prepare(`SELECT package_name, app_name, minutes_used FROM app_usage_daily
    WHERE device_id=? AND parent_id=? AND day_key=? ORDER BY minutes_used DESC, package_name`)
    .bind(c.get('deviceId'), c.get('parentId'), day).all();
  return c.json({ items: results });
});
telemetry.delete('/notifications', async c => {
  if (c.req.header('Origin') !== new URL(c.env.BETTER_AUTH_URL).origin) return c.json({ error: 'Invalid origin' }, 403);
  const res = await c.env.DB.prepare(
    "DELETE FROM messages WHERE device_id=? AND parent_id=? AND channel IN ('WHATSAPP', 'INSTAGRAM', 'NOTIFICATION')"
  ).bind(c.get('deviceId'), c.get('parentId')).run();
  return c.json({ deleted: res.meta.changes ?? 0 });
});
export default telemetry;
