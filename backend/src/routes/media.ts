import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { auth } from '../auth';
import { sha256 } from '../crypto';
import type { Env } from '../env';
import { requireDevice, type DeviceEnv } from '../middleware/device';
import { objectKey, presignGet, presignPut, MAX_THUMB_SIZE, MAX_FULL_SIZE, SIGNED_URL_SECONDS, FULL_RETENTION_MS } from '../services/r2';

type MediaRow = { source_id: string; title?: string; mime_type: string; size_bytes: number; thumb_r2_key: string | null;
  full_r2_key: string | null; full_expires_at: number | null };
type Upload = { id: string; source_id: string; object_key: string; mime_type: string; size_bytes: number;
  variant: 'thumb' | 'full'; expires_at: number; committed_at: number | null };
const DEVICE = new Hono<DeviceEnv>();
DEVICE.use('*', bodyLimit({ maxSize: 4096, onError: c => c.json({ error: 'Request too large' }, 413) }));
DEVICE.use('*', requireDevice);
const uploadSchema = z.object({ source_id: z.string().min(1).max(256), variant: z.enum(['thumb', 'full']),
  mime_type: z.enum(['image/jpeg', 'image/png', 'image/webp', 'video/mp4', 'video/webm']),
  size_bytes: z.number().int().positive().max(MAX_FULL_SIZE) }).strict();
DEVICE.post('/upload-url', async c => {
  const parsed = uploadSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'Invalid upload request' }, 400);
  const data = parsed.data;
  const device = c.get('device');
  const item = await c.env.DB.prepare(`SELECT source_id,mime_type,size_bytes,thumb_r2_key,full_r2_key,full_expires_at
    FROM media_items WHERE device_id=? AND parent_id=? AND source_id=?`)
    .bind(device.id, device.parent_id, data.source_id).first<MediaRow>();
  if (!item) return c.json({ error: 'Not found' }, 404);
  if (data.variant === 'thumb' && (!['image/jpeg', 'image/png', 'image/webp'].includes(data.mime_type) || data.size_bytes > MAX_THUMB_SIZE)) {
    return c.json({ error: 'Invalid thumbnail type or size' }, 400);
  }
  if (data.variant === 'full' && (data.mime_type !== item.mime_type || data.size_bytes !== item.size_bytes || item.size_bytes > MAX_FULL_SIZE)) {
    return c.json({ error: 'Original does not match metadata or exceeds limit' }, 400);
  }
  const now = Date.now(), uploadId = crypto.randomUUID();
  const key = objectKey(device.parent_id, device.id, await sha256(data.source_id), data.variant, uploadId);
  const expires = now + SIGNED_URL_SECONDS * 1000;
  // Construct the capability before inserting; it is never returned unless the
  // conditional D1 insert succeeds. No client can choose its own object key.
  const signed = await presignPut(c.env, key, data.mime_type, data.size_bytes);
  const inserted = await c.env.DB.prepare(`INSERT INTO media_uploads
    (id,device_id,parent_id,source_id,variant,object_key,mime_type,size_bytes,expires_at,created_at)
    SELECT ?,?,?,?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM devices WHERE id=? AND parent_id=? AND revoked_at IS NULL)
    AND EXISTS (SELECT 1 FROM media_items WHERE device_id=? AND parent_id=? AND source_id=?)
    AND (?='thumb' OR EXISTS (SELECT 1 FROM media_upload_grants WHERE device_id=? AND parent_id=? AND source_id=? AND expires_at>?))
    AND NOT EXISTS (SELECT 1 FROM media_uploads WHERE device_id=? AND source_id=? AND variant=? AND committed_at IS NULL AND expires_at>?)
    AND (SELECT count(*) FROM media_uploads WHERE device_id=? AND committed_at IS NULL AND expires_at>?) < 50`)
    .bind(uploadId, device.id, device.parent_id, data.source_id, data.variant, key, data.mime_type, data.size_bytes, expires, now,
      device.id, device.parent_id, device.id, device.parent_id, data.source_id, data.variant,
      device.id, device.parent_id, data.source_id, now, device.id, data.source_id, data.variant, now, device.id, now).run();
  if (!inserted.meta.changes) return c.json({ error: 'Upload not authorized or already pending' }, 409);
  c.header('Cache-Control', 'no-store');
  return c.json({ upload_id: uploadId, url: signed.url, headers: signed.headers, expires_at: expires }, 201);
});

DEVICE.post('/uploads/:id/complete', async c => {
  const device = c.get('device');
  const upload = await c.env.DB.prepare(`SELECT id,source_id,object_key,mime_type,size_bytes,variant,expires_at,committed_at
    FROM media_uploads WHERE id=? AND device_id=? AND parent_id=?`)
    .bind(c.req.param('id'), device.id, device.parent_id).first<Upload>();
  if (!upload) return c.json({ error: 'Not found' }, 404);
  if (upload.committed_at !== null) return c.json({ ok: true });
  if (upload.expires_at <= Date.now()) return c.json({ error: 'Upload expired' }, 410);
  const object = await c.env.MEDIA_BUCKET.head(upload.object_key);
  if (!object || object.size !== upload.size_bytes || object.httpMetadata?.contentType !== upload.mime_type) {
    return c.json({ error: 'Uploaded object missing or does not match' }, 409);
  }
  const now = Date.now();
  const col = upload.variant === 'thumb' ? 'thumb_r2_key' : 'full_r2_key';
  // Retire replaced objects only after existing signed GET URLs have expired.
  // Both the update and upload state transition are transactional in D1.
  const results = await c.env.DB.batch([
    c.env.DB.prepare(`INSERT OR IGNORE INTO retired_media_objects (object_key,delete_after)
      SELECT ${col}, ? FROM media_items WHERE device_id=? AND parent_id=? AND source_id=? AND ${col} IS NOT NULL
      AND EXISTS (SELECT 1 FROM media_uploads WHERE id=? AND committed_at IS NULL AND expires_at>?)`)
      .bind(now + 600_000, device.id, device.parent_id, upload.source_id, upload.id, now),
    c.env.DB.prepare(`UPDATE media_items SET ${col}=?${upload.variant === 'full' ? ',full_expires_at=?' : ''}
      WHERE device_id=? AND parent_id=? AND source_id=?
      AND EXISTS (SELECT 1 FROM media_uploads WHERE id=? AND committed_at IS NULL AND expires_at>?)
      AND EXISTS (SELECT 1 FROM devices WHERE id=? AND parent_id=? AND revoked_at IS NULL)`)
      .bind(...(upload.variant === 'full' ? [upload.object_key, now + FULL_RETENTION_MS] : [upload.object_key]),
        device.id, device.parent_id, upload.source_id, upload.id, now, device.id, device.parent_id),
    c.env.DB.prepare(`UPDATE media_uploads SET committed_at=? WHERE id=? AND committed_at IS NULL AND expires_at>?
      AND EXISTS (SELECT 1 FROM media_items WHERE device_id=? AND parent_id=? AND source_id=? AND ${col}=?)`)
      .bind(now, upload.id, now, device.id, device.parent_id, upload.source_id, upload.object_key),
    ...(upload.variant === 'full' ? [c.env.DB.prepare(`DELETE FROM media_upload_grants WHERE device_id=? AND parent_id=? AND source_id=?
      AND EXISTS (SELECT 1 FROM media_uploads WHERE id=? AND committed_at=?)`)
      .bind(device.id, device.parent_id, upload.source_id, upload.id, now)] : []),
  ]);
  if (!results[2].meta.changes) return c.json({ error: 'Upload expired or authorization changed' }, 409);
  try {
    const stub = c.env.DEVICE_HUB.get(c.env.DEVICE_HUB.idFromName(device.id));
    c.executionCtx.waitUntil(stub.fetch(new Request('https://device-hub.internal/broadcast', {
      method: 'POST',
      headers: { 'x-internal-device-id': device.id, 'x-internal-parent-id': device.parent_id },
      body: JSON.stringify({ type: 'media_uploaded', source_id: upload.source_id, variant: upload.variant }),
    })).catch(() => {}));
  } catch { /* non-fatal */ }
  return c.json({ ok: true });
});

const PARENT = new Hono<{ Bindings: Env }>();
PARENT.post('/:sourceId/request-original', async c => {
  if (c.req.header('Origin') !== new URL(c.env.BETTER_AUTH_URL).origin) return c.json({ error: 'Invalid origin' }, 403);
  const session = await auth(c.env).api.getSession({ headers: c.req.raw.headers });
  if (!session) return c.json({ error: 'Unauthorized' }, 401);
  const deviceId = c.req.param('id'), sourceId = c.req.param('sourceId');
  if (!deviceId || !sourceId) return c.json({ error: 'Not found' }, 404);
  const media = await c.env.DB.prepare(`SELECT m.size_bytes FROM media_items m JOIN devices d ON d.id=m.device_id AND d.parent_id=m.parent_id
    WHERE m.device_id=? AND m.parent_id=? AND m.source_id=? AND d.revoked_at IS NULL`)
    .bind(deviceId, session.user.id, sourceId).first<{ size_bytes: number }>();
  if (!media) return c.json({ error: 'Not found' }, 404);
  if (media.size_bytes > MAX_FULL_SIZE) return c.json({ error: 'Original exceeds 50 MiB limit' }, 413);
  const now = Date.now();
  const granted = await c.env.DB.prepare(`INSERT INTO media_upload_grants (device_id,parent_id,source_id,expires_at,created_at)
    SELECT ?,?,?,?,? WHERE EXISTS (SELECT 1 FROM devices WHERE id=? AND parent_id=? AND revoked_at IS NULL)
    ON CONFLICT(device_id,source_id) DO UPDATE SET expires_at=excluded.expires_at,created_at=excluded.created_at`)
    .bind(deviceId, session.user.id, sourceId, now + 15 * 60_000, now, deviceId, session.user.id).run();
  if (!granted.meta.changes) return c.json({ error: 'Not found' }, 404);
  let notified = false;
  try {
    const stub = c.env.DEVICE_HUB.get(c.env.DEVICE_HUB.idFromName(deviceId));
    const response = await stub.fetch(new Request('https://device-hub.internal/media-grant', { method: 'POST',
      headers: { 'x-internal-device-id': deviceId, 'x-internal-parent-id': session.user.id, 'x-internal-source-id': sourceId } }));
    notified = response.ok;
  } catch { /* grant stays in D1 and will be replayed on device reconnect */ }
  c.header('Cache-Control', 'no-store');
  return c.json({ authorized: true, notified, expires_at: now + 15 * 60_000 }, 202);
});
PARENT.get('/:sourceId/url', async c => {
  const session = await auth(c.env).api.getSession({ headers: c.req.raw.headers });
  if (!session) return c.json({ error: 'Unauthorized' }, 401);
  const variant = c.req.query('variant');
  if (variant !== 'thumb' && variant !== 'full') return c.json({ error: 'Invalid variant' }, 400);
  const item = await c.env.DB.prepare(`SELECT m.source_id,m.title,m.mime_type,m.size_bytes,m.thumb_r2_key,m.full_r2_key,m.full_expires_at
    FROM media_items m JOIN devices d ON d.id=m.device_id AND d.parent_id=m.parent_id
    WHERE m.device_id=? AND m.parent_id=? AND m.source_id=? AND d.revoked_at IS NULL`)
    .bind(c.req.param('id'), session.user.id, c.req.param('sourceId')).first<MediaRow>();
  if (!item) return c.json({ error: 'Not found' }, 404);
  const key = variant === 'thumb' ? item.thumb_r2_key : item.full_expires_at && item.full_expires_at > Date.now() ? item.full_r2_key : null;
  if (!key) return c.json({ error: 'Media not uploaded' }, 404);
  const ttl = variant === 'full' && item.full_expires_at !== null
    ? Math.min(SIGNED_URL_SECONDS, Math.floor((item.full_expires_at - Date.now()) / 1000)) : SIGNED_URL_SECONDS;
  if (ttl < 1) return c.json({ error: 'Media expired' }, 404);
  const download = c.req.query('download') === '1' ? (item.title || item.source_id) : undefined;
  c.header('Cache-Control', 'no-store');
  return c.json({ url: await presignGet(c.env, key, ttl, download), expires_in: ttl });
});
DEVICE.get('/media-grants', async c => {
  const device = c.get('device');
  const { results } = await c.env.DB.prepare(`SELECT g.source_id, g.expires_at, m.mime_type, m.size_bytes, m.title
    FROM media_upload_grants g JOIN media_items m ON m.device_id=g.device_id AND m.parent_id=g.parent_id AND m.source_id=g.source_id
    WHERE g.device_id=? AND g.parent_id=? AND g.expires_at>? ORDER BY g.created_at ASC LIMIT 25`)
    .bind(device.id, device.parent_id, Date.now()).all();
  c.header('Cache-Control', 'no-store');
  return c.json({ items: results });
});
export { DEVICE as deviceMediaRoutes, PARENT as parentMediaRoutes };
