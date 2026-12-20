-- Prevent a command queued while a phone is offline from executing indefinitely later.
ALTER TABLE commands ADD COLUMN expires_at INTEGER;
CREATE INDEX idx_commands_expiry ON commands(status, expires_at);
