import { Hono } from 'hono';
import { auth } from '../auth';
import { sha256 } from '../crypto';
import type { Env } from '../env';

const routes = new Hono<{ Bindings: Env }>();
routes.get('/:role/:id', async c => {
  if (c.req.header('Upgrade')?.toLowerCase() !== 'websocket') return c.json({ error: 'WebSocket upgrade required' }, 426);
  const { role, id } = c.req.param();
  if (role !== 'parent' && role !== 'device') return c.json({ error: 'Not found' }, 404);
  let parentId: string;
  let sessionId: string | undefined;
  if (role === 'parent') {
    if (c.req.header('Origin') !== new URL(c.env.BETTER_AUTH_URL).origin) return c.json({ error: 'Invalid origin' }, 403);
    const session = await auth(c.env).api.getSession({ headers: c.req.raw.headers });
    if (!session) return c.json({ error: 'Unauthorized' }, 401);
    const device = await c.env.DB.prepare('SELECT parent_id FROM devices WHERE id=? AND parent_id=? AND revoked_at IS NULL')
      .bind(id, session.user.id).first<{ parent_id: string }>();
    if (!device) return c.json({ error: 'Not found' }, 404);
    parentId = device.parent_id;
    sessionId = session.session.id;
  } else {
    const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(c.req.header('Authorization') ?? '');
    if (!match) return c.json({ error: 'Unauthorized' }, 401);
    const device = await c.env.DB.prepare('SELECT parent_id FROM devices WHERE id=? AND token_hash=? AND revoked_at IS NULL')
      .bind(id, await sha256(match[1])).first<{ parent_id: string }>();
    if (!device) return c.json({ error: 'Unauthorized' }, 401);
    parentId = device.parent_id;
  }
  const headers = new Headers({ Upgrade: 'websocket', 'x-internal-device-id': id,
    'x-internal-parent-id': parentId, 'x-internal-role': role });
  if (sessionId) headers.set('x-internal-session-id', sessionId);
  const stub = c.env.DEVICE_HUB.get(c.env.DEVICE_HUB.idFromName(id));
  return stub.fetch(new Request('https://device-hub.internal/connect', { headers }));
});
export default routes;
