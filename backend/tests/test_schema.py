"""SQLite invariants for the proposed D1 domain migration; run with unittest."""
import pathlib
import sqlite3
import unittest

MIGRATION = pathlib.Path(__file__).resolve().parents[1] / 'drizzle' / '0001_domain.sql'


class DomainSchemaTests(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(':memory:')
        self.db.execute('PRAGMA foreign_keys=ON')
        self.db.executescript((MIGRATION.parent / '0000_auth.sql').read_text())
        self.db.executescript(MIGRATION.read_text())
        self.db.executescript((MIGRATION.parent / '0002_command_expiry.sql').read_text())
        self.db.executescript((MIGRATION.parent / '0003_media_uploads.sql').read_text())
        self.db.executescript((MIGRATION.parent / '0004_rtc_sessions.sql').read_text())
        self.db.executemany('INSERT INTO "user" (id,name,email,createdAt,updatedAt) VALUES (?,?,?,?,?)',
                            [('a', 'A', 'a@example.test', 0, 0), ('b', 'B', 'b@example.test', 0, 0)])
        self.db.execute('INSERT INTO devices (id,parent_id,token_hash,child_name,model,android_version,last_seen,enrolled_at) VALUES (?,?,?,?,?,?,?,?)',
                        ('d', 'a', 'hash', 'child', 'model', 35, 0, 0))

    def tearDown(self):
        self.db.close()

    def test_wrong_tenant_cannot_be_attached_to_device(self):
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute('INSERT INTO messages VALUES (?,?,?,?,?,?,?)',
                            ('d', '1', 'b', 'SMS', 'sender', 'text', 1))

    def test_source_ids_are_unique_per_device(self):
        self.db.execute('INSERT INTO messages VALUES (?,?,?,?,?,?,?)',
                        ('d', '1', 'a', 'SMS', 'sender', 'text', 1))
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute('INSERT INTO messages VALUES (?,?,?,?,?,?,?)',
                            ('d', '1', 'a', 'SMS', 'sender', 'other', 2))

    def test_device_delete_cascades(self):
        self.db.execute('INSERT INTO messages VALUES (?,?,?,?,?,?,?)',
                        ('d', '1', 'a', 'SMS', 'sender', 'text', 1))
        self.db.execute('DELETE FROM devices WHERE id=?', ('d',))
        self.assertEqual(self.db.execute('SELECT COUNT(*) FROM messages').fetchone()[0], 0)

    def test_media_deletion_retains_cleanup_obligations(self):
        self.db.execute("INSERT INTO media_items (device_id,source_id,parent_id,title,media_type,mime_type,size_bytes,thumb_r2_key,full_r2_key,captured_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
                        ('d', 'm', 'a', 'photo', 'IMAGE', 'image/jpeg', 3, 'thumb-key', 'full-key', 1))
        self.db.execute("INSERT INTO media_uploads (id,device_id,parent_id,source_id,variant,object_key,mime_type,size_bytes,expires_at,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
                        ('upload', 'd', 'a', 'm', 'thumb', 'pending-key', 'image/jpeg', 3, 100, 0))
        self.db.execute('DELETE FROM devices WHERE id=?', ('d',))
        keys = {row[0] for row in self.db.execute('SELECT object_key FROM retired_media_objects')}
        self.assertEqual(keys, {'thumb-key', 'full-key', 'pending-key'})

    def test_device_with_rtc_session_cannot_lose_cleanup_obligation(self):
        self.db.execute("INSERT INTO rtc_sessions (id,device_id,parent_id,role,state,created_at,expires_at) VALUES (?,?,?,'publisher','NEW',?,?)",
                        ('rtc', 'd', 'a', 0, 100))
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute('DELETE FROM devices WHERE id=?', ('d',))

    def test_parent_delete_cascades(self):
        self.db.execute('INSERT INTO pairing_codes VALUES (?,?,?,?,?,?,?)',
                        ('p', 'code-hash', 'a', 'label', 100, None, 0))
        self.db.execute('DELETE FROM "user" WHERE id=?', ('a',))
        self.assertEqual(self.db.execute('SELECT COUNT(*) FROM devices').fetchone()[0], 0)
        self.assertEqual(self.db.execute('SELECT COUNT(*) FROM pairing_codes').fetchone()[0], 0)


if __name__ == '__main__':
    unittest.main()
