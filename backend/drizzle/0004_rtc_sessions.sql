-- Experimental Realtime session authorization records, not media or SDP.
CREATE TABLE rtc_sessions (
  id TEXT PRIMARY KEY, device_id TEXT NOT NULL, parent_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('publisher', 'subscriber')),
  owner_session_id TEXT, state TEXT NOT NULL CHECK (state IN ('NEW','BUSY','AWAITING_ANSWER','READY','ERROR','CLOSED')),
  track_name TEXT, mid TEXT, publisher_id TEXT, provider_closed_at INTEGER, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  FOREIGN KEY (device_id, parent_id) REFERENCES devices(id, parent_id) ON DELETE RESTRICT,
  CHECK ((role='publisher' AND owner_session_id IS NULL) OR (role='subscriber' AND owner_session_id IS NOT NULL))
);
CREATE INDEX idx_rtc_device ON rtc_sessions(device_id, parent_id, role, state, expires_at);
CREATE INDEX idx_rtc_expiry ON rtc_sessions(expires_at);
