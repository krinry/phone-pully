import type { Env } from '../env';
import { closeTrack } from './realtime';

/** Keep SFU cleanup records independent of authentication-session lifetime.
 * Wait beyond the upstream request timeout before reaping an expired session. */
export async function pruneRtcSessions(env: Env, now: number): Promise<void> {
  const rows = await env.DB.prepare(`SELECT id,mid,provider_closed_at FROM rtc_sessions WHERE expires_at<?
    ORDER BY expires_at LIMIT 10`).bind(now - 60_000)
    .all<{ id: string; mid: string | null; provider_closed_at: number | null }>();
  let failed = false;
  for (const row of rows.results) {
    try {
      await env.DB.prepare("UPDATE rtc_sessions SET state='CLOSED' WHERE id=? AND expires_at<?").bind(row.id, now - 60_000).run();
      // Re-read after the state change in case a previously in-flight request
      // registered a track between the initial query and the close.
      const current = await env.DB.prepare('SELECT mid,provider_closed_at FROM rtc_sessions WHERE id=?')
        .bind(row.id).first<{ mid: string | null; provider_closed_at: number | null }>();
      if (!current) continue;
      if (current.mid && !current.provider_closed_at) await closeTrack(env, row.id, current.mid);
      await env.DB.prepare('DELETE FROM rtc_sessions WHERE id=? AND expires_at<?').bind(row.id, now - 60_000).run();
    } catch { failed = true; }
  }
  if (failed) throw new Error('Some expired Realtime sessions could not be cleaned up');
}
