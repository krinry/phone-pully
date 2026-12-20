import { createMiddleware } from 'hono/factory';
import { sha256 } from '../crypto';
import type { Env } from '../env';

export type DeviceIdentity = { id: string; parent_id: string };
export type DeviceEnv = { Bindings: Env; Variables: { device: DeviceIdentity } };

export const requireDevice = createMiddleware<DeviceEnv>(async (c, next) => {
  const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(c.req.header('Authorization') ?? '');
  if (!match) return c.json({ error: 'Unauthorized' }, 401);
  const hash = await sha256(match[1]);
  const device = await c.env.DB.prepare(
    'SELECT id, parent_id FROM devices WHERE token_hash = ? AND revoked_at IS NULL'
  ).bind(hash).first<DeviceIdentity>();
  if (!device) return c.json({ error: 'Unauthorized' }, 401);
  c.set('device', device);
  await next();
});
