-- Extended features: geofences, browser history, blocked domains, device stats, replyable notifications.
CREATE TABLE IF NOT EXISTS geofences (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  parent_id TEXT NOT NULL,
  name TEXT NOT NULL,
  latitude REAL NOT NULL,
  longitude REAL NOT NULL,
  radius_m INTEGER NOT NULL CHECK (radius_m BETWEEN 50 AND 10000),
  last_state TEXT NOT NULL DEFAULT 'UNKNOWN' CHECK (last_state IN ('UNKNOWN','INSIDE','OUTSIDE')),
  created_at INTEGER NOT NULL,
  FOREIGN KEY (device_id, parent_id) REFERENCES devices(id, parent_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_geofences_device ON geofences(device_id, parent_id);

CREATE TABLE IF NOT EXISTS geofence_events (
  id TEXT PRIMARY KEY,
  geofence_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  parent_id TEXT NOT NULL,
  geofence_name TEXT NOT NULL,
  event_type TEXT NOT NULL CHECK (event_type IN ('ENTER','EXIT')),
  latitude REAL NOT NULL,
  longitude REAL NOT NULL,
  occurred_at INTEGER NOT NULL,
  FOREIGN KEY (device_id, parent_id) REFERENCES devices(id, parent_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_geo_events_device_time ON geofence_events(device_id, occurred_at DESC);

CREATE TABLE IF NOT EXISTS browser_history (
  device_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  parent_id TEXT NOT NULL,
  browser_pkg TEXT NOT NULL,
  domain TEXT NOT NULL,
  url TEXT NOT NULL,
  title TEXT,
  visited_at INTEGER NOT NULL,
  PRIMARY KEY (device_id, source_id),
  FOREIGN KEY (device_id, parent_id) REFERENCES devices(id, parent_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_browser_device_time ON browser_history(device_id, visited_at DESC);

CREATE TABLE IF NOT EXISTS blocked_domains (
  device_id TEXT NOT NULL,
  domain TEXT NOT NULL,
  parent_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (device_id, domain),
  FOREIGN KEY (device_id, parent_id) REFERENCES devices(id, parent_id) ON DELETE CASCADE
);

ALTER TABLE devices ADD COLUMN storage_free_mb INTEGER;
ALTER TABLE devices ADD COLUMN storage_total_mb INTEGER;
ALTER TABLE devices ADD COLUMN ram_free_mb INTEGER;
ALTER TABLE devices ADD COLUMN ram_total_mb INTEGER;
ALTER TABLE devices ADD COLUMN wifi_ssid TEXT;
ALTER TABLE devices ADD COLUMN ringer_mode TEXT;
ALTER TABLE messages ADD COLUMN can_reply INTEGER NOT NULL DEFAULT 0;
