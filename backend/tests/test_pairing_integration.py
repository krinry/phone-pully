"""Exercise pairing against Wrangler's real local D1 transaction implementation.

Run separately with: python3 tests/test_pairing_integration.py
"""
import concurrent.futures
import base64
import hmac
import urllib.parse
import hashlib
import json
import pathlib
import os
import socket
import sqlite3
import subprocess
import tempfile
import time
import unittest
import urllib.error
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parents[1]
WRANGLER = str(ROOT / 'node_modules' / '.bin' / 'wrangler')
CODE = 'a' * 43
EXPIRED_CODE = 'b' * 43


class PairingIntegration(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory()
        subprocess.run([WRANGLER, '--config', 'wrangler.test.jsonc', 'd1', 'migrations', 'apply', 'DB', '--local', '--persist-to', cls.temp.name],
                       cwd=ROOT, check=True, stdout=subprocess.DEVNULL)
        for path in pathlib.Path(cls.temp.name).rglob('*.sqlite'):
            db = sqlite3.connect(path)
            if db.execute("SELECT count(*) FROM sqlite_master WHERE name='pairing_codes'").fetchone()[0]:
                cls.db_path = path
                db.execute('PRAGMA foreign_keys=ON')
                db.execute('INSERT INTO "user" (id,name,email,createdAt,updatedAt) VALUES (?,?,?,?,?)',
                           ('parent', 'Parent', 'parent@example.test', 0, 0))
                db.execute('INSERT INTO "user" (id,name,email,createdAt,updatedAt) VALUES (?,?,?,?,?)',
                           ('other', 'Other', 'other@example.test', 0, 0))
                now = int(time.time() * 1000)
                for user in ['parent', 'other']:
                    db.execute('INSERT INTO session (id,expiresAt,token,createdAt,updatedAt,userId) VALUES (?,?,?,?,?,?)',
                               (user + '-session', now + 3600000, user + '-token', now, now, user))
                db.execute('INSERT INTO session (id,expiresAt,token,createdAt,updatedAt,userId) VALUES (?,?,?,?,?,?)',
                           ('parent2-session', now + 3600000, 'parent2-token', now, now, 'parent'))
                for ident, code, expiry in [('valid', CODE, now + 600000), ('expired', EXPIRED_CODE, now - 1)]:
                    db.execute('INSERT INTO pairing_codes VALUES (?,?,?,?,?,?,?)',
                               (ident, hashlib.sha256(code.encode()).hexdigest(), 'parent', 'Child', expiry, None, now))
                db.commit()
                db.close()
                break
            db.close()
        else:
            raise RuntimeError('Local D1 database not found')
        with socket.socket() as s:
            s.bind(('127.0.0.1', 0))
            cls.port = s.getsockname()[1]
        cls.proc = subprocess.Popen([WRANGLER, '--config', 'wrangler.test.jsonc', 'dev', '--local', '--ip', '127.0.0.1', '--port', str(cls.port),
                                     '--persist-to', cls.temp.name, '--test-scheduled',
                                     '--var', f'BETTER_AUTH_URL:http://localhost:{cls.port}',
                                     '--var', 'BETTER_AUTH_SECRET:testing-secret-with-at-least-32-characters',
                                     '--var', 'GOOGLE_CLIENT_ID:test', '--var', 'GOOGLE_CLIENT_SECRET:test',
                                     '--var', 'R2_ACCOUNT_ID:' + 'a' * 32,
                                     '--var', 'R2_ACCESS_KEY_ID:testkey', '--var', 'R2_SECRET_ACCESS_KEY:testsecret',
                                     '--var', 'RTC_EXPERIMENTAL:true'],
                                    cwd=ROOT, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        for _ in range(100):
            if cls.proc.poll() is not None:
                raise RuntimeError('Wrangler exited before starting')
            try:
                cls.request('GET', '/api/health')
                break
            except (OSError, urllib.error.URLError):
                time.sleep(.1)
        else:
            cls.proc.terminate()
            raise RuntimeError('Wrangler did not start')

    @classmethod
    def tearDownClass(cls):
        cls.proc.terminate()
        try:
            cls.proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            cls.proc.kill()
            cls.proc.wait()
        cls.temp.cleanup()

    @classmethod
    def request(cls, method, path, body=None, headers=None):
        headers = headers or {}
        data = None
        if body is not None:
            data = json.dumps(body).encode()
            headers['Content-Type'] = 'application/json'
        request = urllib.request.Request(f'http://127.0.0.1:{cls.port}{path}', data=data, headers=headers, method=method)
        try:
            response = urllib.request.urlopen(request, timeout=10)
        except urllib.error.HTTPError as error:
            response = error
        with response:
            content = response.read().decode()
            try:
                return response.status, json.loads(content)
            except json.JSONDecodeError:
                return response.status, content

    @staticmethod
    def cookie(user):
        token = user + '-token'
        sig = base64.b64encode(hmac.new(b'testing-secret-with-at-least-32-characters', token.encode(), hashlib.sha256).digest()).decode()
        return 'better-auth.session_token=' + urllib.parse.quote(token + '.' + sig, safe='')

    def test_single_use_expiry_and_revocation(self):
        parent = {'Cookie': self.cookie('parent'), 'Origin': f'http://localhost:{self.port}'}
        other = {'Cookie': self.cookie('other')}
        self.assertEqual(self.request('POST', '/api/pairing/codes', {'label': 'Child'}, {'Cookie': self.cookie('parent')})[0], 403)
        status, code_response = self.request('POST', '/api/pairing/codes', {'label': 'Second child'}, parent)
        self.assertEqual(status, 201)
        self.assertEqual(len(code_response['code']), 43)
        self.assertEqual(code_response['qr']['code'], code_response['code'])
        claim = lambda code: self.request('POST', '/api/pairing/claim',
                                          {'code': code, 'model': 'Test', 'android_version': 35})
        self.assertEqual(claim(EXPIRED_CODE)[0], 400)
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as executor:
            results = list(executor.map(claim, [CODE, CODE]))
        self.assertEqual(sorted(r[0] for r in results), [201, 400])
        winner = next(body for status, body in results if status == 201)
        token, device_id = winner['device_token'], winner['device_id']
        status, devices = self.request('GET', '/api/devices', headers=parent)
        self.assertEqual(status, 200)
        self.assertEqual([d['id'] for d in devices['devices']], [device_id])
        self.assertEqual(self.request('GET', '/api/devices', headers=other), (200, {'devices': []}))
        self.assertEqual(self.request('GET', '/api/devices')[0], 401)
        self.assertEqual(self.request('GET', f'/api/devices/{device_id}', headers=parent)[0], 200)
        self.assertEqual(self.request('GET', f'/api/devices/{device_id}', headers=other)[0], 404)
        self.assertEqual(self.request('GET', '/api/device/me', headers={'Authorization': f'Bearer {token}'}),
                         (200, {'device_id': device_id}))
        headers = {'Authorization': f'Bearer {token}'}
        now = int(time.time() * 1000)
        with sqlite3.connect(self.db_path) as db:
            db.execute("INSERT INTO rtc_sessions (id,device_id,parent_id,role,state,track_name,created_at,expires_at) VALUES (?,?,?,'publisher','READY',?,?,?)",
                       ('publisher', device_id, 'parent', 'screen', now, now + 600000))
            db.execute("INSERT INTO rtc_sessions (id,device_id,parent_id,role,owner_session_id,state,created_at,expires_at) VALUES (?,?,?,'subscriber',?,'NEW',?,?)",
                       ('subscriber', device_id, 'parent', 'parent-session', now, now + 600000))
            db.execute("INSERT INTO rtc_sessions (id,device_id,parent_id,role,owner_session_id,state,created_at,expires_at) VALUES (?,?,?,'subscriber',?,'NEW',?,?)",
                       ('subscriber-other-session', device_id, 'parent', 'parent2-session', now, now + 600000))
        publications = f'/api/rtc/publications?device_id={device_id}'
        self.assertEqual(self.request('GET', publications, headers=parent)[1]['items'][0]['track_name'], 'screen')
        self.assertEqual(self.request('GET', publications, headers=other)[0], 401)
        self.assertEqual(self.request('GET', publications, headers=headers)[0], 401)
        self.assertEqual(self.request('POST', '/api/rtc/turn-credentials', {'device_id': device_id}, other)[0], 401)
        self.assertEqual(self.request('POST', '/api/rtc/turn-credentials', {'device_id': device_id}, {'Cookie': self.cookie('parent')})[0], 401)
        subscription = {'device_id': device_id, 'subscriber_session_id': 'subscriber', 'publisher_session_id': 'publisher', 'track_name': 'screen'}
        self.assertEqual(self.request('POST', '/api/rtc/subscribe', subscription, other)[0], 401)
        self.assertEqual(self.request('POST', '/api/rtc/subscribe', {**subscription, 'subscriber_session_id': 'subscriber-other-session'}, parent)[0], 404)
        self.assertEqual(self.request('POST', '/api/rtc/subscribe', {**subscription, 'publisher_session_id': 'unowned'}, parent)[0], 404)
        self.assertEqual(self.request('POST', '/api/rtc/sessions/publisher/tracks', {'device_id': device_id, 'track_name': 'screen', 'mid': '0', 'session_description': {'type': 'offer', 'sdp': 'v=0'}}, parent)[0], 401)
        self.assertEqual(self.request('PUT', '/api/rtc/sessions/subscriber/renegotiate', {'device_id': device_id, 'session_description': {'type': 'answer', 'sdp': 'v=0'}}, parent)[0], 409)

        batch = {'calls': [{'source_id': 'call', 'number': '123', 'call_type': 'INCOMING',
                            'duration_sec': 10, 'occurred_at': now}],
                 'messages': [{'source_id': 'msg', 'channel': 'SMS', 'sender': '123',
                               'body': 'hello', 'occurred_at': now}],
                 'locations': [{'source_id': 'loc', 'latitude': 20, 'longitude': 77, 'recorded_at': now}]}
        self.assertEqual(self.request('POST', '/api/sync/batch', batch, headers.copy()), (200, {'accepted': 3}))
        self.assertEqual(self.request('POST', '/api/sync/batch', batch, headers.copy()), (200, {'accepted': 3}))
        self.assertEqual(self.request('POST', '/api/sync/batch', {'parent_id': 'another'}, headers.copy())[0], 400)
        self.assertEqual(self.request('POST', '/api/sync/fcm-token', {'fcm_token': 'token'}, headers.copy())[0], 404)
        app_batch = {'apps': [{'package_name': 'com.example.game', 'app_name': 'Game', 'category': 'Games', 'used_today_min': 12, 'updated_at': now}]}
        self.assertEqual(self.request('POST', '/api/sync/batch', app_batch, headers.copy())[0], 200)
        self.assertEqual(self.request('GET', f'/api/devices/{device_id}/apps', headers=other)[0], 404)
        self.assertEqual(self.request('GET', f'/api/devices/{device_id}/apps', headers=parent)[1]['items'][0]['blocked'], 0)
        self.assertEqual(self.request('PATCH', f'/api/devices/{device_id}/apps/com.example.game', {'blocked': True}, other)[0], 403)
        self.assertEqual(self.request('PATCH', f'/api/devices/{device_id}/apps/com.example.game', {'blocked': True}, parent)[0], 200)
        self.assertEqual(self.request('PATCH', f'/api/devices/{device_id}/apps/com.example.game', {'daily_limit_min': 2000}, parent)[0], 400)
        policy = self.request('GET', '/api/device/policies', headers=headers)[1]
        self.assertEqual(policy['policy']['version'], 1)
        self.assertEqual(policy['app_rules'][0]['blocked'], 1)
        self.assertEqual(self.request('POST', '/api/sync/batch', app_batch, headers.copy())[0], 200)
        self.assertEqual(self.request('GET', '/api/device/policies', headers=headers)[1]['app_rules'][0]['blocked'], 1)
        media_source = 'photo/../one'
        media = {'media': [{'source_id': media_source, 'title': 'Photo', 'media_type': 'IMAGE',
                            'mime_type': 'image/jpeg', 'size_bytes': 3, 'captured_at': now}]}
        self.assertEqual(self.request('POST', '/api/sync/batch', media, headers.copy())[0], 200)
        self.assertEqual(self.request('POST', '/api/sync/batch', media, headers.copy())[0], 200)
        parent_media = f'/api/devices/{device_id}/media/{urllib.parse.quote(media_source, safe="")}'
        self.assertEqual(self.request('POST', parent_media + '/request-original', {}, other)[0], 403)
        self.assertEqual(self.request('POST', parent_media + '/request-original', {}, {'Cookie': self.cookie('other'), 'Origin': f'http://localhost:{self.port}'})[0], 404)
        full_body = {'source_id': media_source, 'variant': 'full', 'mime_type': 'image/jpeg', 'size_bytes': 3}
        self.assertEqual(self.request('POST', '/api/media/upload-url', full_body, headers.copy())[0], 409)
        thumb_body = {'source_id': media_source, 'variant': 'thumb', 'mime_type': 'image/webp', 'size_bytes': 3}
        self.assertEqual(self.request('POST', '/api/media/upload-url', {**thumb_body, 'size_bytes': 600000}, headers.copy())[0], 400)
        self.assertEqual(self.request('POST', '/api/media/upload-url', {**thumb_body, 'mime_type': 'video/mp4'}, headers.copy())[0], 400)
        status, thumb = self.request('POST', '/api/media/upload-url', thumb_body, headers.copy())
        self.assertEqual(status, 201)
        signed = urllib.parse.urlparse(thumb['url'])
        self.assertEqual(signed.hostname, 'a' * 32 + '.r2.cloudflarestorage.com')
        self.assertIn(f'/phone-pully-media/parent/{device_id}/thumbs/{hashlib.sha256(media_source.encode()).hexdigest()}/', signed.path)
        self.assertEqual(urllib.parse.parse_qs(signed.query)['X-Amz-SignedHeaders'], ['content-length;content-type;host'])
        self.assertEqual(thumb['headers'], {'Content-Type': 'image/webp', 'Content-Length': '3'})
        self.assertEqual(self.request('POST', '/api/media/upload-url', thumb_body, headers.copy())[0], 409)
        complete = f'/api/media/uploads/{thumb["upload_id"]}/complete'
        self.assertEqual(self.request('POST', complete, {}, headers.copy())[0], 409)
        data_file = pathlib.Path(self.temp.name) / 'media.bin'
        data_file.write_bytes(b'abc')
        key = urllib.parse.unquote(signed.path).lstrip('/')
        subprocess.run([WRANGLER, '--config', 'wrangler.test.jsonc', 'r2', 'object', 'put', key, '--local', '--persist-to', self.temp.name,
                        '--file', str(data_file), '--content-type', 'image/webp'], cwd=ROOT, check=True,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.assertEqual(self.request('POST', complete, {}, headers.copy()), (200, {'ok': True}))
        self.assertEqual(self.request('POST', complete, {}, headers.copy()), (200, {'ok': True}))
        self.assertEqual(self.request('GET', parent_media + '/url?variant=thumb', headers=other)[0], 404)
        self.assertEqual(self.request('GET', parent_media + '/url?variant=thumb', headers=parent)[0], 200)
        self.assertEqual(self.request('GET', parent_media + '/url?variant=full', headers=parent)[0], 404)
        self.assertEqual(self.request('POST', parent_media + '/request-original', {}, parent)[0], 202)
        status, full = self.request('POST', '/api/media/upload-url', full_body, headers.copy())
        self.assertEqual(status, 201)
        full_key = urllib.parse.unquote(urllib.parse.urlparse(full['url']).path).lstrip('/')
        self.assertIn('/downloads/', full_key)
        subprocess.run([WRANGLER, '--config', 'wrangler.test.jsonc', 'r2', 'object', 'put', full_key, '--local', '--persist-to', self.temp.name,
                        '--file', str(data_file), '--content-type', 'image/jpeg'], cwd=ROOT, check=True,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.assertEqual(self.request('POST', f'/api/media/uploads/{full["upload_id"]}/complete', {}, headers.copy())[0], 200)
        self.assertEqual(self.request('GET', parent_media + '/url?variant=full', headers=parent)[0], 200)
        self.assertEqual(self.request('POST', '/api/media/upload-url', full_body, headers.copy())[0], 409)
        with sqlite3.connect(self.db_path) as db:
            db.execute('UPDATE media_items SET full_expires_at=? WHERE device_id=? AND source_id=?', (now - 1, device_id, media_source))
        for stream in ['calls', 'messages', 'contacts', 'media', 'location', 'usage?day=2026-01-01']:
            url = f'/api/devices/{device_id}/{stream}'
            self.assertEqual(self.request('GET', url, headers=parent)[0], 200)
            self.assertEqual(self.request('GET', url, headers=other)[0], 404)
            self.assertEqual(self.request('GET', url)[0], 401)
        self.assertEqual(len(self.request('GET', f'/api/devices/{device_id}/calls', headers=parent)[1]['items']), 1)
        self.assertEqual(self.request('GET', f'/api/devices/{device_id}/calls?cursor=bad', headers=parent)[0], 400)
        more = {'messages': [{'source_id': 'msg2', 'channel': 'SMS', 'sender': '123', 'body': 'two', 'occurred_at': now}]}
        self.assertEqual(self.request('POST', '/api/sync/batch', more, headers.copy())[0], 200)
        status, page = self.request('GET', f'/api/devices/{device_id}/messages?limit=1', headers=parent)
        self.assertEqual(status, 200)
        self.assertIsNotNone(page['next_cursor'])
        status, second = self.request('GET', f'/api/devices/{device_id}/messages?limit=1&cursor={page["next_cursor"]}', headers=parent)
        self.assertEqual(status, 200)
        self.assertNotEqual(page['items'][0]['source_id'], second['items'][0]['source_id'])
        with sqlite3.connect(self.db_path) as db:
            for table in ['call_logs', 'messages', 'location_points']:
                self.assertEqual(db.execute(f'SELECT count(*) FROM {table} WHERE parent_id=?', ('parent',)).fetchone()[0], 2 if table == 'messages' else 1)
            # Leave a recent row and expire an old row through the actual Cron handler.
            db.execute('INSERT INTO messages (device_id,source_id,parent_id,channel,sender,body,occurred_at) VALUES (?,?,?,?,?,?,?)',
                       (device_id, 'old', 'parent', 'SMS', 'sender', 'old', now - 31 * 86400000))
        self.assertEqual(self.request('GET', '/__scheduled?cron=0+3+*+*+*')[0], 200)
        for _ in range(30):
            with sqlite3.connect(self.db_path) as db:
                count = db.execute('SELECT count(*) FROM messages').fetchone()[0]
            if count == 2:
                break
            time.sleep(.1)
        self.assertEqual(count, 2)
        self.assertEqual(self.request('GET', parent_media + '/url?variant=full', headers=parent)[0], 404)
        for _ in range(50):
            with sqlite3.connect(self.db_path) as db:
                remaining = db.execute('SELECT full_r2_key FROM media_items WHERE device_id=? AND source_id=?', (device_id, media_source)).fetchone()[0]
            if remaining is None:
                break
            time.sleep(.1)
        self.assertIsNone(remaining)
        absent = subprocess.run([WRANGLER, '--config', 'wrangler.test.jsonc', 'r2', 'object', 'get', full_key, '--local', '--persist-to', self.temp.name,
                                 '--file', str(pathlib.Path(self.temp.name) / 'expired.bin')], cwd=ROOT,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.assertNotEqual(absent.returncode, 0)
        with sqlite3.connect(self.db_path) as db:
            row = db.execute('SELECT token_hash FROM devices WHERE id=?', (device_id,)).fetchone()
            self.assertEqual(row[0], hashlib.sha256(token.encode()).hexdigest())
            self.assertNotEqual(row[0], token)
            self.assertEqual(db.execute('SELECT count(*) FROM devices').fetchone()[0], 1)
            db.execute("INSERT INTO commands (id,device_id,parent_id,action,payload_json,status,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?)",
                       ('00000000-0000-4000-8000-000000000001', device_id, 'parent', 'SYNC_ALL', '{}', 'PENDING', now - 30000, now - 1000))
        subprocess.run(['node', 'tests/realtime_check.mjs'], cwd=ROOT, check=True,
                       env={**os.environ, 'PORT': str(self.port), 'DEVICE_ID': device_id, 'DEVICE_TOKEN': token,
                            'PARENT_COOKIE': self.cookie('parent'), 'PARENT2_COOKIE': self.cookie('parent2'), 'OTHER_COOKIE': self.cookie('other')}, timeout=55)
        self.assertEqual(self.request('POST', f'/api/devices/{device_id}/commands', {'id': '11111111-1111-4111-8111-111111111199', 'action': 'SEND_SMS', 'payload': {'recipient': '+1234567890', 'message': 'Hi', 'subId': 1}, 'expires_in_seconds': 60}, parent)[0], 404)
        self.assertEqual(self.request('POST', f'/api/devices/{device_id}/commands', {'id': '11111111-1111-4111-8111-111111111198', 'action': 'CAPTURE_SNAPSHOT', 'payload': {}, 'expires_in_seconds': 60}, parent)[0], 404)
        self.assertEqual(self.request('PATCH', f'/api/devices/{device_id}/policies', {'camera_disabled': True, 'safe_search_enforced': False, 'lock_message': 'Study time'}, parent)[0], 404)
        self.assertEqual(self.request('GET', '/api/device/me', headers={'Authorization': f'Bearer {token}'})[0], 401)
        self.assertEqual(self.request('GET', '/api/device/me')[0], 401)


if __name__ == '__main__':
    unittest.main()
