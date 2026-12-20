import { DurableObject } from 'cloudflare:workers';
import { z } from 'zod';
import type { Env } from '../env';

type Attachment = { role: 'parent' | 'device'; deviceId: string; parentId: string; sessionId?: string };
const status = z.object({ type: z.literal('status'), payload: z.object({
  battery: z.number().int().min(0).max(100), charging: z.boolean(), network: z.string().max(80),
  currentApp: z.string().max(256), screenTimeMin: z.number().int().min(0).max(1440),
  storageFreeMb: z.number().int().min(0).max(10_000_000).optional(),
  storageTotalMb: z.number().int().min(0).max(10_000_000).optional(),
  ramFreeMb: z.number().int().min(0).max(1_000_000).optional(),
  ramTotalMb: z.number().int().min(0).max(1_000_000).optional(),
  wifiSsid: z.string().max(128).nullable().optional(),
  ringerMode: z.enum(['NORMAL', 'VIBRATE', 'SILENT']).optional(),
  ts: z.number().int().nonnegative().max(8640000000000000),
}).strict() }).strict();
const ping = z.object({ type: z.literal('ping') }).strict();
const commandSync = z.object({ type: z.literal('command_sync') }).strict();
const rtcState = z.object({ type: z.literal('rtc_state'), payload: z.object({
  state: z.enum(['READY', 'STOPPED', 'ERROR']), sessionId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).optional(),
  trackName: z.string().regex(/^[A-Za-z0-9_.-]{1,80}$/).optional(), error: z.string().max(200).optional(),
}).strict() }).strict().refine(x =>
  x.payload.state === 'ERROR' ? true : (!!x.payload.sessionId && (x.payload.state !== 'READY' || !!x.payload.trackName))
);
const ack = z.object({ type: z.literal('command_ack'), id: z.string().uuid(),
  status: z.enum(['EXECUTED', 'FAILED']), error: z.string().max(500).optional() }).strict();
const remoteInput = z.object({
  type: z.literal('remote_input'),
  payload: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('TOUCH'), x: z.number().min(0).max(1), y: z.number().min(0).max(1) }).strict(),
    z.object({ kind: z.literal('SWIPE'), x1: z.number().min(0).max(1), y1: z.number().min(0).max(1),
      x2: z.number().min(0).max(1), y2: z.number().min(0).max(1), durationMs: z.number().int().min(50).max(2000).default(300) }).strict(),
    z.object({ kind: z.literal('NAV'), action: z.enum(['HOME', 'BACK', 'RECENTS', 'NOTIFICATIONS']) }).strict(),
    z.object({ kind: z.literal('TYPE'), text: z.string().min(1).max(500) }).strict(),
  ]),
}).strict();
type Command = { id: string; action: string; payload_json: string; expires_at: number };


/** Internal-only DO: its fetch is reachable through the authenticated Worker,
 * never directly from the public internet. Sockets use the hibernation API. */
export class DeviceHubDO extends DurableObject<Env> {
  private async stillActive(meta: Attachment): Promise<boolean> {
    const device = await this.env.DB.prepare('SELECT 1 AS ok FROM devices WHERE id=? AND parent_id=? AND revoked_at IS NULL')
      .bind(meta.deviceId, meta.parentId).first();
    if (!device) return false;
    if (meta.role === 'parent') {
      if (!meta.sessionId) return false;
      return !!await this.env.DB.prepare('SELECT 1 AS ok FROM session WHERE id=? AND "userId"=? AND "expiresAt">?')
        .bind(meta.sessionId, meta.parentId, Date.now()).first();
    }
    return true;
  }

  private async broadcastParents(message: string): Promise<void> {
    for (const socket of this.ctx.getWebSockets('parent')) {
      const meta = socket.deserializeAttachment() as Attachment;
      if (!(await this.stillActive(meta))) { socket.close(1008, 'Authorization expired'); continue; }
      try { socket.send(message); } catch { /* already disconnected */ }
    }
  }

  private async deliver(socket: WebSocket, meta: Attachment, command: Command): Promise<boolean> {
    if (socket.readyState !== WebSocket.OPEN || !(await this.stillActive(meta))) return false;
    // Mark first: an ACK can arrive immediately after the WebSocket send. A
    // crash between the D1 write and send is recovered by reconnect/re-sync.
    const updated = await this.env.DB.prepare(`UPDATE commands SET status='DELIVERED'
      WHERE id=? AND device_id=? AND parent_id=? AND status IN ('PENDING','DELIVERED') AND expires_at>?
      AND EXISTS (SELECT 1 FROM devices WHERE id=? AND parent_id=? AND revoked_at IS NULL)`)
      .bind(command.id, meta.deviceId, meta.parentId, Date.now(), meta.deviceId, meta.parentId).run();
    if (!updated.meta.changes) return true;
    try {
      socket.send(JSON.stringify({ type: 'command', id: command.id, action: command.action,
        payload: JSON.parse(command.payload_json), expires_at: command.expires_at }));
      return true;
    } catch { return false; }
  }

  private async flush(socket: WebSocket, meta: Attachment, reconnect: boolean): Promise<void> {
    const now = Date.now();
    await this.env.DB.prepare(`UPDATE commands SET status='EXPIRED' WHERE device_id=? AND parent_id=?
      AND status IN ('PENDING','DELIVERED') AND expires_at IS NOT NULL AND expires_at<=?`)
      .bind(meta.deviceId, meta.parentId, now).run();
    const statuses = reconnect ? "('PENDING','DELIVERED')" : "('PENDING')";
    const { results } = await this.env.DB.prepare(`SELECT id,action,payload_json,expires_at FROM commands
      WHERE device_id=? AND parent_id=? AND status IN ${statuses} AND expires_at>? ORDER BY created_at, id LIMIT 100`)
      .bind(meta.deviceId, meta.parentId, now).all<Command>();
    for (const command of results) if (!(await this.deliver(socket, meta, command))) break;
    if (reconnect && socket.readyState === WebSocket.OPEN && await this.stillActive(meta)) {
      const grants = await this.env.DB.prepare(`SELECT source_id,expires_at FROM media_upload_grants
        WHERE device_id=? AND parent_id=? AND expires_at>? ORDER BY created_at ASC LIMIT 25`)
        .bind(meta.deviceId, meta.parentId, now).all<{ source_id: string; expires_at: number }>();
      for (const grant of grants.results) {
        try {
          socket.send(JSON.stringify({ type: 'media_upload_grant', source_id: grant.source_id, expires_at: grant.expires_at }));
        } catch { break; }
      }
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const deviceId = request.headers.get('x-internal-device-id');
    const parentId = request.headers.get('x-internal-parent-id');
    if (!deviceId || !parentId) return new Response('Bad request', { status: 400 });
    if (url.pathname === '/revoke' && request.method === 'POST') {
      for (const socket of this.ctx.getWebSockets()) {
        try { socket.close(1008, 'Device revoked'); } catch { /* already disconnected */ }
      }
      return new Response(null, { status: 204 });
    }
    if (url.pathname === '/broadcast' && request.method === 'POST') {
      const text = await request.text();
      if (text.length <= 2048) await this.broadcastParents(text);
      return new Response(null, { status: 204 });
    }
    if (url.pathname === '/media-grant' && request.method === 'POST') {
      const sourceId = request.headers.get('x-internal-source-id');
      if (!sourceId || sourceId.length > 256) return new Response('Bad request', { status: 400 });
      const grant = await this.env.DB.prepare(`SELECT g.source_id,g.expires_at FROM media_upload_grants g
        JOIN devices d ON d.id=g.device_id AND d.parent_id=g.parent_id
        WHERE g.device_id=? AND g.parent_id=? AND g.source_id=? AND g.expires_at>? AND d.revoked_at IS NULL`)
        .bind(deviceId, parentId, sourceId, Date.now()).first<{ source_id: string; expires_at: number }>();
      if (!grant) return new Response('Not found', { status: 404 });
      const device = this.ctx.getWebSockets('device').find(s => s.readyState === WebSocket.OPEN);
      let online = false;
      if (device && await this.stillActive(device.deserializeAttachment() as Attachment)) {
        try {
          device.send(JSON.stringify({ type: 'media_upload_grant', source_id: grant.source_id, expires_at: grant.expires_at }));
          online = true;
        } catch { /* offline */ }
      }
      let wake = false;
      if (!online) {
        const now = Date.now(), lastWake = await this.ctx.storage.get<number>('lastWake') ?? 0;
        if (now - lastWake >= 60_000) { await this.ctx.storage.put('lastWake', now); wake = true; }
      }
      return Response.json({ online, wake });
    }
    if (url.pathname === '/policy' && request.method === 'POST') {
      const policy = await this.env.DB.prepare(`SELECT p.version FROM device_policies p JOIN devices d ON d.id=p.device_id AND d.parent_id=p.parent_id
        WHERE p.device_id=? AND p.parent_id=? AND d.revoked_at IS NULL`).bind(deviceId, parentId).first<{ version: number }>();
      if (!policy) return new Response('Not found', { status: 404 });
      const device = this.ctx.getWebSockets('device').find(s => s.readyState === WebSocket.OPEN);
      let online = false;
      if (device && await this.stillActive(device.deserializeAttachment() as Attachment)) {
        try { device.send(JSON.stringify({ type: 'policy_updated', version: policy.version })); online = true; } catch { /* offline */ }
      }
      let wake = false;
      if (!online) {
        const now = Date.now(), lastWake = await this.ctx.storage.get<number>('lastWake') ?? 0;
        if (now - lastWake >= 60_000) { await this.ctx.storage.put('lastWake', now); wake = true; }
      }
      return Response.json({ online, wake });
    }
    if (url.pathname === '/dispatch' && request.method === 'POST') {
      const commandId = request.headers.get('x-internal-command-id');
      if (!commandId) return new Response('Bad request', { status: 400 });
      const command = await this.env.DB.prepare(`SELECT id,action,payload_json,expires_at FROM commands
        WHERE id=? AND device_id=? AND parent_id=? AND status IN ('PENDING','DELIVERED') AND expires_at>?`)
        .bind(commandId, deviceId, parentId, Date.now()).first<Command>();
      let online = false;
      if (command) {
        const socket = this.ctx.getWebSockets('device').find(s => s.readyState === WebSocket.OPEN);
        if (socket) online = await this.deliver(socket, socket.deserializeAttachment() as Attachment, command);
      }
      let wake = false;
      if (command && !online) {
        const now = Date.now();
        const lastWake = await this.ctx.storage.get<number>('lastWake') ?? 0;
        if (now - lastWake >= 60_000) {
          await this.ctx.storage.put('lastWake', now);
          wake = true;
        }
      }
      return Response.json({ online, wake });
    }
    const role = request.headers.get('x-internal-role');
    const sessionId = request.headers.get('x-internal-session-id') ?? undefined;
    if (url.pathname !== '/connect' || request.headers.get('Upgrade')?.toLowerCase() !== 'websocket' ||
        (role !== 'parent' && role !== 'device')) return new Response('Bad request', { status: 400 });
    const meta: Attachment = { role, deviceId, parentId, sessionId };
    if (!(await this.stillActive(meta))) return new Response('Unauthorized', { status: 401 });
    if (role === 'device') {
      for (const old of this.ctx.getWebSockets('device')) {
        try { old.close(1008, 'Replaced by a newer connection'); } catch { /* already closed */ }
      }
    }
    const pair = new WebSocketPair();
    const client = pair[0];
    const socket = pair[1];
    socket.serializeAttachment(meta);
    this.ctx.acceptWebSocket(socket, [role]);
    if (role === 'device') {
      await this.env.DB.prepare('UPDATE devices SET is_online=1, last_seen=? WHERE id=? AND parent_id=? AND revoked_at IS NULL')
        .bind(Date.now(), deviceId, parentId).run();
      await this.broadcastParents(JSON.stringify({ type: 'presence', online: true }));
      await this.flush(socket, meta, true);
    } else {
      socket.send(JSON.stringify({ type: 'presence', online: this.ctx.getWebSockets('device').some(s => s.readyState === WebSocket.OPEN) }));
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const meta = socket.deserializeAttachment() as Attachment;
    if (typeof message !== 'string' || message.length > 4096) { socket.close(1009, 'Invalid message'); return; }
    if (!(await this.stillActive(meta))) { socket.close(1008, 'Authorization expired'); return; }
    let parsed: unknown;
    try { parsed = JSON.parse(message); } catch { socket.close(1007, 'Invalid JSON'); return; }
    if (ping.safeParse(parsed).success) { socket.send(JSON.stringify({ type: 'pong' })); return; }
    const input = remoteInput.safeParse(parsed);
    if (meta.role === 'parent' && input.success) {
      // Ephemeral in-memory relay only; never persist remote input events to D1.
      const device = this.ctx.getWebSockets('device').find(s => s.readyState === WebSocket.OPEN);
      if (device && await this.stillActive(device.deserializeAttachment() as Attachment)) {
        try { device.send(JSON.stringify(input.data)); } catch { /* device disconnected */ }
      }
      return;
    }
    if (meta.role === 'device' && commandSync.safeParse(parsed).success) {
      await this.flush(socket, meta, true);
      return;
    }
    const acknowledged = ack.safeParse(parsed);
    if (meta.role === 'device' && acknowledged.success) {
      const data = acknowledged.data;
      const update = await this.env.DB.prepare(`UPDATE commands SET status=?, error=?, executed_at=?
        WHERE id=? AND device_id=? AND parent_id=? AND status IN ('DELIVERED','EXPIRED')
        AND EXISTS (SELECT 1 FROM devices WHERE id=? AND parent_id=? AND revoked_at IS NULL)`)
        .bind(data.status, data.status === 'FAILED' ? data.error ?? null : null, Date.now(), data.id,
          meta.deviceId, meta.parentId, meta.deviceId, meta.parentId).run();
      if (update.meta.changes) {
        await this.broadcastParents(JSON.stringify({ type: 'command_ack', id: data.id, status: data.status,
          ...(data.status === 'FAILED' && data.error ? { error: data.error } : {}) }));
        await this.flush(socket, meta, false);
      }
      return;
    }
    const rtc = rtcState.safeParse(parsed);
    if (meta.role === 'device' && rtc.success && this.env.RTC_EXPERIMENTAL === 'true') {
      const payload = rtc.data.payload;
      if (payload.sessionId) {
        const publication = await this.env.DB.prepare(`SELECT id,track_name,state FROM rtc_sessions WHERE id=? AND device_id=?
          AND parent_id=? AND role='publisher' AND expires_at>?`)
          .bind(payload.sessionId, meta.deviceId, meta.parentId, Date.now())
          .first<{ id: string; track_name: string | null; state: string }>();
        if (!publication || (payload.state === 'READY' && (publication.state !== 'READY' || payload.trackName !== publication.track_name))) {
          socket.close(1008, 'Invalid publication'); return;
        }
      }
      await this.broadcastParents(JSON.stringify(rtc.data));
      return;
    }
    const validated = status.safeParse(parsed);
    if (meta.role !== 'device' || !validated.success) { socket.close(1008, 'Unsupported message'); return; }
    const now = Date.now();
    const lastStatusWrite = await this.ctx.storage.get<number>('lastStatusWrite') ?? 0;
    if (now - lastStatusWrite >= 60000) {
      const p = validated.data.payload;
      await this.env.DB.prepare(`UPDATE devices SET last_seen=?, battery_level=?, is_charging=?, network_type=?, current_app=?, screen_time_today_min=?,
        storage_free_mb=COALESCE(?, storage_free_mb), storage_total_mb=COALESCE(?, storage_total_mb),
        ram_free_mb=COALESCE(?, ram_free_mb), ram_total_mb=COALESCE(?, ram_total_mb),
        wifi_ssid=CASE WHEN ? IS NOT NULL THEN ? ELSE wifi_ssid END,
        ringer_mode=COALESCE(?, ringer_mode)
        WHERE id=? AND parent_id=? AND revoked_at IS NULL`).bind(
          now, p.battery, Number(p.charging), p.network, p.currentApp, p.screenTimeMin,
          p.storageFreeMb ?? null, p.storageTotalMb ?? null,
          p.ramFreeMb ?? null, p.ramTotalMb ?? null,
          p.wifiSsid ?? null, p.wifiSsid ?? null,
          p.ringerMode ?? null,
          meta.deviceId, meta.parentId
        ).run();
      await this.ctx.storage.put('lastStatusWrite', now);
    }
    await this.broadcastParents(JSON.stringify(validated.data));
  }

  async webSocketClose(socket: WebSocket, code: number, reason: string): Promise<void> {
    try { socket.close(code, reason); } catch { /* already closed */ }
    const meta = socket.deserializeAttachment() as Attachment;
    if (meta?.role !== 'device') return;
    // The closing socket may still be returned by getWebSockets during the close event.
    const others = this.ctx.getWebSockets('device').filter(s => s !== socket && s.readyState === WebSocket.OPEN);
    if (others.length === 0) {
      await this.env.DB.prepare('UPDATE devices SET is_online=0, last_seen=? WHERE id=? AND parent_id=?')
        .bind(Date.now(), meta.deviceId, meta.parentId).run();
      await this.broadcastParents(JSON.stringify({ type: 'presence', online: false }));
    }
  }
  async webSocketError(socket: WebSocket): Promise<void> { await this.webSocketClose(socket, 1011, 'Socket error'); }
}
