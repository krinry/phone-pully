/** D1 timestamps are milliseconds. Contacts, policies, and media are not
 * automatically removed here: they have different lifecycle semantics. */
export async function pruneTelemetry(db: D1Database, now: number): Promise<void> {
  const cutoff = now - 30 * 24 * 60 * 60 * 1000;
  await db.batch([
    db.prepare('DELETE FROM call_logs WHERE occurred_at < ?').bind(cutoff),
    db.prepare('DELETE FROM messages WHERE occurred_at < ?').bind(cutoff),
    db.prepare('DELETE FROM location_points WHERE recorded_at < ?').bind(cutoff),
    db.prepare('DELETE FROM commands WHERE created_at < ?').bind(cutoff),
    db.prepare('DELETE FROM browser_history WHERE visited_at < ?').bind(cutoff),
    db.prepare('DELETE FROM geofence_events WHERE occurred_at < ?').bind(cutoff),
    db.prepare('DELETE FROM pairing_codes WHERE expires_at < ?').bind(now),
  ]);
}

/** Bounded, retryable R2 cleanup. Delete failures are surfaced to the scheduler
 * and their D1 records are retained for a future run. */
export async function pruneMedia(db: D1Database, bucket: R2Bucket, now: number): Promise<void> {
  let failed = false;
  const full = await db.prepare(`SELECT device_id,parent_id,source_id,full_r2_key FROM media_items
    WHERE full_r2_key IS NOT NULL AND full_expires_at<=? LIMIT 100`).bind(now)
    .all<{ device_id: string; parent_id: string; source_id: string; full_r2_key: string }>();
  for (const item of full.results) {
    try {
      await bucket.delete(item.full_r2_key);
      await db.prepare(`UPDATE media_items SET full_r2_key=NULL,full_expires_at=NULL
        WHERE device_id=? AND parent_id=? AND source_id=? AND full_r2_key=? AND full_expires_at<=?`)
        .bind(item.device_id, item.parent_id, item.source_id, item.full_r2_key, now).run();
    } catch { failed = true; }
  }
  const uploads = await db.prepare(`SELECT id,object_key FROM media_uploads
    WHERE committed_at IS NULL AND expires_at<=? LIMIT 100`).bind(now - 600_000)
    .all<{ id: string; object_key: string }>();
  for (const upload of uploads.results) {
    try {
      await bucket.delete(upload.object_key);
      await db.prepare('DELETE FROM media_uploads WHERE id=? AND committed_at IS NULL AND expires_at<=?')
        .bind(upload.id, now - 600_000).run();
    } catch { failed = true; }
  }
  const retired = await db.prepare(`SELECT object_key FROM retired_media_objects r WHERE delete_after<=?
    AND NOT EXISTS (SELECT 1 FROM media_items m WHERE m.thumb_r2_key=r.object_key OR m.full_r2_key=r.object_key)
    LIMIT 100`).bind(now).all<{ object_key: string }>();
  for (const item of retired.results) {
    try {
      await bucket.delete(item.object_key);
      await db.prepare(`DELETE FROM retired_media_objects WHERE object_key=? AND delete_after<=?
        AND NOT EXISTS (SELECT 1 FROM media_items m WHERE m.thumb_r2_key=? OR m.full_r2_key=?)`)
        .bind(item.object_key, now, item.object_key, item.object_key).run();
    } catch { failed = true; }
  }
  await db.batch([
    db.prepare('DELETE FROM media_upload_grants WHERE expires_at<=?').bind(now),
    db.prepare('DELETE FROM media_uploads WHERE committed_at IS NOT NULL AND committed_at<=?').bind(now - 7 * 86400000),
  ]);
  if (failed) throw new Error('Some R2 cleanup operations failed and will be retried');
}
