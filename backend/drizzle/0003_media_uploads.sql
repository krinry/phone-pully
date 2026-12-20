-- Upload capability tracking. Signed PUT URLs are short lived; incomplete
-- objects are collected only after their URLs have expired plus a grace period.
CREATE TABLE media_upload_grants (
  device_id TEXT NOT NULL, parent_id TEXT NOT NULL, source_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY(device_id, source_id),
  FOREIGN KEY(device_id, parent_id) REFERENCES devices(id, parent_id) ON DELETE CASCADE,
  FOREIGN KEY(device_id, source_id) REFERENCES media_items(device_id, source_id) ON DELETE CASCADE
);
CREATE TABLE media_uploads (
  id TEXT PRIMARY KEY, device_id TEXT NOT NULL, parent_id TEXT NOT NULL, source_id TEXT NOT NULL,
  variant TEXT NOT NULL CHECK(variant IN ('thumb','full')), object_key TEXT NOT NULL UNIQUE,
  mime_type TEXT NOT NULL, size_bytes INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL, committed_at INTEGER,
  FOREIGN KEY(device_id, parent_id) REFERENCES devices(id, parent_id) ON DELETE CASCADE,
  FOREIGN KEY(device_id, source_id) REFERENCES media_items(device_id, source_id) ON DELETE CASCADE
);
CREATE INDEX idx_media_upload_expiry ON media_uploads(committed_at, expires_at);
-- No cascading FK: cleanup obligations must survive a parent/device deletion.
CREATE TABLE retired_media_objects (object_key TEXT PRIMARY KEY, delete_after INTEGER NOT NULL);
CREATE INDEX idx_retired_media_time ON retired_media_objects(delete_after);
CREATE INDEX idx_media_full_expiry ON media_items(full_expires_at);

-- Preserve cleanup obligations when account/device/media deletion cascades.
CREATE TRIGGER retire_media_after_delete AFTER DELETE ON media_items BEGIN
  INSERT OR IGNORE INTO retired_media_objects(object_key, delete_after)
    SELECT OLD.thumb_r2_key, CAST(strftime('%s','now') AS INTEGER)*1000 + 600000 WHERE OLD.thumb_r2_key IS NOT NULL;
  INSERT OR IGNORE INTO retired_media_objects(object_key, delete_after)
    SELECT OLD.full_r2_key, CAST(strftime('%s','now') AS INTEGER)*1000 + 600000 WHERE OLD.full_r2_key IS NOT NULL;
END;
CREATE TRIGGER retire_upload_after_delete AFTER DELETE ON media_uploads WHEN OLD.committed_at IS NULL BEGIN
  INSERT OR IGNORE INTO retired_media_objects(object_key, delete_after)
    VALUES (OLD.object_key, MAX(OLD.expires_at + 600000, CAST(strftime('%s','now') AS INTEGER)*1000 + 600000));
END;
