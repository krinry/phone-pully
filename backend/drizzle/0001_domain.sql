-- Domain tables for the Cloudflare migration. Apply the Better Auth migration
-- creating "user" first. Timestamps are Unix milliseconds throughout.
PRAGMA foreign_keys = ON;

CREATE TABLE pairing_codes (
  id TEXT PRIMARY KEY, code_hash TEXT NOT NULL UNIQUE,
  parent_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  label TEXT NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_pairing_parent ON pairing_codes(parent_id);

CREATE TABLE devices (
  id TEXT PRIMARY KEY,
  parent_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE, child_name TEXT NOT NULL, model TEXT NOT NULL,
  android_version INTEGER NOT NULL, app_version TEXT, fcm_token TEXT,
  is_online INTEGER NOT NULL DEFAULT 0 CHECK (is_online IN (0, 1)),
  last_seen INTEGER NOT NULL, battery_level INTEGER CHECK (battery_level BETWEEN 0 AND 100),
  is_charging INTEGER NOT NULL DEFAULT 0 CHECK (is_charging IN (0, 1)),
  network_type TEXT, current_app TEXT, screen_time_today_min INTEGER NOT NULL DEFAULT 0,
  enrolled_at INTEGER NOT NULL, revoked_at INTEGER,
  UNIQUE (id, parent_id)
);
CREATE INDEX idx_devices_parent ON devices(parent_id);

-- The composite foreign keys prevent rows from claiming a different parent
-- than their device. API queries must still explicitly authorize every request.
CREATE TABLE device_policies (
  device_id TEXT PRIMARY KEY, parent_id TEXT NOT NULL,
  device_locked INTEGER NOT NULL DEFAULT 0, lock_message TEXT NOT NULL DEFAULT 'Device is locked by parent.',
  camera_disabled INTEGER NOT NULL DEFAULT 0, safe_search_enforced INTEGER NOT NULL DEFAULT 1,
  version INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL,
  FOREIGN KEY (device_id, parent_id) REFERENCES devices(id, parent_id) ON DELETE CASCADE
);
CREATE TABLE app_rules (
  device_id TEXT NOT NULL, parent_id TEXT NOT NULL, package_name TEXT NOT NULL,
  app_name TEXT NOT NULL, category TEXT NOT NULL DEFAULT 'Other', blocked INTEGER NOT NULL DEFAULT 0,
  daily_limit_min INTEGER NOT NULL DEFAULT 0, used_today_min INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL, PRIMARY KEY (device_id, package_name),
  FOREIGN KEY (device_id, parent_id) REFERENCES devices(id, parent_id) ON DELETE CASCADE
);
CREATE TABLE commands (
  id TEXT PRIMARY KEY, device_id TEXT NOT NULL, parent_id TEXT NOT NULL,
  action TEXT NOT NULL, payload_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PENDING','DELIVERED','EXECUTED','FAILED','EXPIRED')),
  error TEXT, created_at INTEGER NOT NULL, executed_at INTEGER,
  FOREIGN KEY (device_id, parent_id) REFERENCES devices(id, parent_id) ON DELETE CASCADE
);
CREATE INDEX idx_commands_device_status ON commands(device_id, status, created_at DESC);
CREATE INDEX idx_commands_retention ON commands(created_at);

CREATE TABLE call_logs (
  device_id TEXT NOT NULL, source_id TEXT NOT NULL, parent_id TEXT NOT NULL,
  number TEXT NOT NULL, contact_name TEXT, call_type TEXT NOT NULL,
  duration_sec INTEGER NOT NULL, occurred_at INTEGER NOT NULL,
  PRIMARY KEY (device_id, source_id),
  FOREIGN KEY (device_id, parent_id) REFERENCES devices(id, parent_id) ON DELETE CASCADE
);
CREATE INDEX idx_calls_device_time ON call_logs(device_id, occurred_at DESC);
CREATE INDEX idx_calls_retention ON call_logs(occurred_at);
CREATE TABLE messages (
  device_id TEXT NOT NULL, source_id TEXT NOT NULL, parent_id TEXT NOT NULL,
  channel TEXT NOT NULL, sender TEXT NOT NULL, body TEXT NOT NULL, occurred_at INTEGER NOT NULL,
  PRIMARY KEY (device_id, source_id),
  FOREIGN KEY (device_id, parent_id) REFERENCES devices(id, parent_id) ON DELETE CASCADE
);
CREATE INDEX idx_messages_device_time ON messages(device_id, occurred_at DESC);
CREATE INDEX idx_messages_retention ON messages(occurred_at);
CREATE TABLE contacts (
  device_id TEXT NOT NULL, source_id TEXT NOT NULL, parent_id TEXT NOT NULL,
  name TEXT NOT NULL, phone TEXT NOT NULL, is_starred INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL, PRIMARY KEY (device_id, source_id),
  FOREIGN KEY (device_id, parent_id) REFERENCES devices(id, parent_id) ON DELETE CASCADE
);
CREATE TABLE sim_cards (
  device_id TEXT NOT NULL, sub_id INTEGER NOT NULL, parent_id TEXT NOT NULL,
  slot_index INTEGER NOT NULL, display_name TEXT, carrier_name TEXT, phone_number TEXT,
  PRIMARY KEY (device_id, sub_id),
  FOREIGN KEY (device_id, parent_id) REFERENCES devices(id, parent_id) ON DELETE CASCADE
);
CREATE TABLE location_points (
  id INTEGER PRIMARY KEY AUTOINCREMENT, device_id TEXT NOT NULL, parent_id TEXT NOT NULL, source_id TEXT NOT NULL,
  latitude REAL NOT NULL, longitude REAL NOT NULL, accuracy REAL, speed REAL, recorded_at INTEGER NOT NULL,
  UNIQUE (device_id, source_id),
  FOREIGN KEY (device_id, parent_id) REFERENCES devices(id, parent_id) ON DELETE CASCADE
);
CREATE INDEX idx_location_device_time ON location_points(device_id, recorded_at DESC);
CREATE INDEX idx_location_retention ON location_points(recorded_at);
CREATE TABLE app_usage_daily (
  device_id TEXT NOT NULL, day_key TEXT NOT NULL, package_name TEXT NOT NULL,
  parent_id TEXT NOT NULL, app_name TEXT NOT NULL, minutes_used INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (device_id, day_key, package_name),
  FOREIGN KEY (device_id, parent_id) REFERENCES devices(id, parent_id) ON DELETE CASCADE
);
CREATE TABLE media_items (
  device_id TEXT NOT NULL, source_id TEXT NOT NULL, parent_id TEXT NOT NULL,
  title TEXT NOT NULL, media_type TEXT NOT NULL, mime_type TEXT NOT NULL, size_bytes INTEGER NOT NULL,
  thumb_r2_key TEXT, full_r2_key TEXT, full_expires_at INTEGER, captured_at INTEGER NOT NULL,
  PRIMARY KEY (device_id, source_id),
  FOREIGN KEY (device_id, parent_id) REFERENCES devices(id, parent_id) ON DELETE CASCADE
);
CREATE INDEX idx_media_device_time ON media_items(device_id, captured_at DESC);
CREATE TABLE sync_cursors (
  device_id TEXT NOT NULL, parent_id TEXT NOT NULL, stream_name TEXT NOT NULL,
  cursor_value TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (device_id, stream_name),
  FOREIGN KEY (device_id, parent_id) REFERENCES devices(id, parent_id) ON DELETE CASCADE
);
