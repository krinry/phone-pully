import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { auth } from '../auth';
import type { Env } from '../env';

const emptyPayload = z.object({}).strict();
const sendSmsPayload = z.object({
  recipient: z.string().trim().min(3).max(40),
  message: z.string().trim().min(1).max(1000),
  subId: z.number().int().min(-1).max(1000).default(-1),
}).strict();

const screenSharePayload = z.object({
  fps: z.number().int().min(10).max(30).default(30),
  max_width: z.number().int().min(360).max(1080).default(720),
}).strict();
const liveMediaPayload = z.object({
  kind: z.enum(['MIC', 'CAM_FRONT', 'CAM_BACK']),
}).strict();
const ringerPayload = z.object({
  mode: z.enum(['NORMAL', 'VIBRATE', 'SILENT']),
}).strict();
const replyNotifPayload = z.object({
  source_id: z.string().min(1).max(256),
  text: z.string().trim().min(1).max(1000),
}).strict();
const liveGpsPayload = z.object({
  enabled: z.boolean(),
}).strict();

const commandSchema = z.discriminatedUnion('action', [
  z.object({ id: z.string().uuid(), action: z.literal('LOCK_DEVICE'), payload: emptyPayload.default({}), expires_in_seconds: z.number().int().min(10).max(900).default(300) }).strict(),
  z.object({ id: z.string().uuid(), action: z.literal('UNLOCK_DEVICE'), payload: emptyPayload.default({}), expires_in_seconds: z.number().int().min(10).max(900).default(300) }).strict(),
  z.object({ id: z.string().uuid(), action: z.literal('TRIGGER_ALARM'), payload: emptyPayload.default({}), expires_in_seconds: z.number().int().min(10).max(900).default(300) }).strict(),
  z.object({ id: z.string().uuid(), action: z.literal('STOP_ALARM'), payload: emptyPayload.default({}), expires_in_seconds: z.number().int().min(10).max(900).default(120) }).strict(),
  z.object({ id: z.string().uuid(), action: z.literal('SET_RINGER_MODE'), payload: ringerPayload, expires_in_seconds: z.number().int().min(10).max(900).default(120) }).strict(),
  z.object({ id: z.string().uuid(), action: z.literal('SYNC_ALL'), payload: emptyPayload.default({}), expires_in_seconds: z.number().int().min(10).max(900).default(300) }).strict(),
  z.object({ id: z.string().uuid(), action: z.literal('CAPTURE_SNAPSHOT'), payload: emptyPayload.default({}), expires_in_seconds: z.number().int().min(10).max(900).default(120) }).strict(),
  z.object({ id: z.string().uuid(), action: z.literal('SEND_SMS'), payload: sendSmsPayload, expires_in_seconds: z.number().int().min(10).max(900).default(300) }).strict(),
  z.object({ id: z.string().uuid(), action: z.literal('REPLY_NOTIFICATION'), payload: replyNotifPayload, expires_in_seconds: z.number().int().min(10).max(900).default(120) }).strict(),
  z.object({ id: z.string().uuid(), action: z.literal('SET_LIVE_GPS'), payload: liveGpsPayload, expires_in_seconds: z.number().int().min(10).max(900).default(120) }).strict(),
  z.object({ id: z.string().uuid(), action: z.literal('START_SCREEN_SHARE'), payload: screenSharePayload.default({ fps: 30, max_width: 720 }), expires_in_seconds: z.number().int().min(10).max(900).default(120) }).strict(),
  z.object({ id: z.string().uuid(), action: z.literal('STOP_SCREEN_SHARE'), payload: emptyPayload.default({}), expires_in_seconds: z.number().int().min(10).max(900).default(120) }).strict(),
  z.object({ id: z.string().uuid(), action: z.literal('START_LIVE_MEDIA'), payload: liveMediaPayload, expires_in_seconds: z.number().int().min(10).max(900).default(120) }).strict(),
  z.object({ id: z.string().uuid(), action: z.literal('STOP_LIVE_MEDIA'), payload: emptyPayload.default({}), expires_in_seconds: z.number().int().min(10).max(900).default(120) }).strict(),
]);

const commands = new Hono<{ Bindings: Env }>();
commands.use('*', bodyLimit({ maxSize: 4096, onError: c => c.json({ error: 'Request too large' }, 413) }));
commands.post('/', async c => {
  if (c.req.header('Origin') !== new URL(c.env.BETTER_AUTH_URL).origin) return c.json({ error: 'Invalid origin' }, 403);
  const session = await auth(c.env).api.getSession({ headers: c.req.raw.headers });
  if (!session) return c.json({ error: 'Unauthorized' }, 401);
  const parsed = commandSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'Invalid command' }, 400);
  const { id, action, payload, expires_in_seconds: ttl } = parsed.data;
  const deviceId = c.req.param('id');
  if (!deviceId) return c.json({ error: 'Not found' }, 404);
  const device = await c.env.DB.prepare('SELECT id FROM devices WHERE id=? AND parent_id=? AND revoked_at IS NULL')
    .bind(deviceId, session.user.id).first();
  if (!device) return c.json({ error: 'Not found' }, 404);
  const now = Date.now();
  const payloadJson = JSON.stringify(payload);
  await c.env.DB.prepare(`INSERT INTO commands (id,device_id,parent_id,action,payload_json,status,created_at,expires_at)
    SELECT ?,id,parent_id,?,?,'PENDING',?,? FROM devices WHERE id=? AND parent_id=? AND revoked_at IS NULL
    AND (SELECT COUNT(*) FROM commands WHERE device_id=? AND parent_id=?
         AND status IN ('PENDING','DELIVERED') AND expires_at>?) < 100
    ON CONFLICT(id) DO NOTHING`).bind(id, action, payloadJson, now, now + ttl * 1000,
    deviceId, session.user.id, deviceId, session.user.id, now).run();
  const row = await c.env.DB.prepare(`SELECT id, action, payload_json, status, created_at, expires_at FROM commands
    WHERE id=? AND device_id=? AND parent_id=?`).bind(id, deviceId, session.user.id)
    .first<{ id: string; action: string; payload_json: string; status: string; created_at: number; expires_at: number }>();
  if (!row) return c.json({ error: 'Command could not be queued or pending queue is full' }, 409);
  if (row.action !== action || row.payload_json !== payloadJson || row.expires_at - row.created_at !== ttl * 1000) {
    return c.json({ error: 'Command id already used with different content' }, 409);
  }
  const effectiveStatus = (row.status === 'PENDING' || row.status === 'DELIVERED') && row.expires_at <= Date.now()
    ? 'EXPIRED' : row.status;
  let notified = false;
  if (effectiveStatus === 'PENDING' || effectiveStatus === 'DELIVERED') {
    try {
      const stub = c.env.DEVICE_HUB.get(c.env.DEVICE_HUB.idFromName(deviceId));
      const response = await stub.fetch(new Request('https://device-hub.internal/dispatch', { method: 'POST',
        headers: { 'x-internal-device-id': deviceId, 'x-internal-parent-id': session.user.id, 'x-internal-command-id': id } }));
      notified = response.ok;
    } catch { /* queued in D1; reconnect or retry will trigger delivery */ }
  }
  c.header('Cache-Control', 'no-store');
  return c.json({ id, status: effectiveStatus, queued: true, notified }, 202);
});
commands.get('/', async c => {
  const session = await auth(c.env).api.getSession({ headers: c.req.raw.headers });
  if (!session) return c.json({ error: 'Unauthorized' }, 401);
  const id = c.req.param('id');
  const device = await c.env.DB.prepare('SELECT id FROM devices WHERE id=? AND parent_id=? AND revoked_at IS NULL')
    .bind(id, session.user.id).first();
  if (!device) return c.json({ error: 'Not found' }, 404);
  const { results } = await c.env.DB.prepare(`SELECT id, action, payload_json, CASE WHEN status IN ('PENDING','DELIVERED') AND expires_at <= ?
    THEN 'EXPIRED' ELSE status END AS status, error, created_at, executed_at, expires_at
    FROM commands WHERE device_id=? AND parent_id=? ORDER BY created_at DESC, id DESC LIMIT 50`)
    .bind(Date.now(), id, session.user.id).all();
  c.header('Cache-Control', 'no-store');
  return c.json({ items: results });
});
export default commands;
