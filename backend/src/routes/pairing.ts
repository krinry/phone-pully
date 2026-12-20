import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { auth } from '../auth';
import { newCredential, sha256 } from '../crypto';
import type { Env } from '../env';

const pairing = new Hono<{ Bindings: Env }>();
const labelSchema = z.object({ label: z.string().trim().min(1).max(80) }).strict();
const claimSchema = z.object({
  code: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  model: z.string().trim().min(1).max(120),
  android_version: z.number().int().min(1).max(100),
  app_version: z.string().max(80).optional(),
}).strict();

pairing.use('*', bodyLimit({ maxSize: 8192, onError: c => c.json({ error: 'Request too large' }, 413) }));
pairing.post('/codes', async c => {
  // Session cookies are ambient credentials: require the configured origin for
  // state-changing browser requests rather than trusting the Host header.
  if (c.req.header('Origin') !== new URL(c.env.BETTER_AUTH_URL).origin) {
    return c.json({ error: 'Invalid origin' }, 403);
  }
  const session = await auth(c.env).api.getSession({ headers: c.req.raw.headers });
  if (!session) return c.json({ error: 'Unauthorized' }, 401);
  const parsed = labelSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'Invalid request' }, 400);
  const code = newCredential();
  const now = Date.now();
  const expiresAt = now + 10 * 60 * 1000;
  await c.env.DB.prepare(`INSERT INTO pairing_codes (id, code_hash, parent_id, label, expires_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?)`).bind(crypto.randomUUID(), await sha256(code), session.user.id,
    parsed.data.label, expiresAt, now).run();
  c.header('Cache-Control', 'no-store');
  return c.json({ code, expires_at: expiresAt, qr: { url: new URL(c.env.BETTER_AUTH_URL).origin, code } }, 201);
});

pairing.post('/claim', async c => {
  const parsed = claimSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'Invalid request' }, 400);
  const data = parsed.data;
  const codeHash = await sha256(data.code);
  const token = newCredential();
  const tokenHash = await sha256(token);
  const deviceId = crypto.randomUUID();
  const now = Date.now();
  // D1 batch executes both statements sequentially in a single transaction.
  // Insertion is conditional on the unused code; the following update is
  // conditional on this exact insertion. Concurrent claimants cannot both win.
  const result = await c.env.DB.batch([
    c.env.DB.prepare(`INSERT INTO devices
      (id, parent_id, token_hash, child_name, model, android_version, app_version, last_seen, enrolled_at)
      SELECT ?, parent_id, ?, label, ?, ?, ?, ?, ? FROM pairing_codes
      WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?`)
      .bind(deviceId, tokenHash, data.model, data.android_version, data.app_version ?? null,
        now, now, codeHash, now),
    c.env.DB.prepare(`UPDATE pairing_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL
      AND EXISTS (SELECT 1 FROM devices WHERE id = ? AND token_hash = ?)`)
      .bind(now, codeHash, deviceId, tokenHash),
  ]);
  if (result[0].meta.changes !== 1) return c.json({ error: 'Invalid or expired pairing code' }, 400);
  c.header('Cache-Control', 'no-store');
  return c.json({ device_id: deviceId, device_token: token }, 201);
});
export default pairing;
