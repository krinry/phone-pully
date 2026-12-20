import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';

const { PORT, DEVICE_ID, DEVICE_TOKEN, PARENT_COOKIE, PARENT2_COOKIE, OTHER_COOKIE } = process.env;
const host = `127.0.0.1:${PORT}`;
const origin = `http://localhost:${PORT}`;
const timer = setTimeout(() => { console.error('Realtime test timed out'); process.exit(1); }, 45000);
function connect(role, headers) {
  const socket = new WebSocket(`ws://${host}/ws/${role}/${DEVICE_ID}`, { headers });
  socket.on('error', () => {});
  const queue = [];
  let waiter;
  socket.on('message', data => {
    const value = JSON.parse(data.toString());
    if (waiter) { const resolve = waiter; waiter = undefined; resolve(value); }
    else queue.push(value);
  });
  socket.next = () => queue.length ? Promise.resolve(queue.shift()) : new Promise(resolve => { waiter = resolve; });
  return socket;
}
async function rejected(socket, status) {
  const [, response] = await once(socket, 'unexpected-response');
  assert.equal(response.statusCode, status);
  response.destroy();
  socket.terminate();
}
await rejected(connect('parent', { Cookie: OTHER_COOKIE, Origin: origin }), 404);
await rejected(connect('parent', { Cookie: PARENT_COOKIE, Origin: 'https://attacker.example' }), 403);
await rejected(connect('device', { Authorization: `Bearer ${'x'.repeat(43)}` }), 401);
const endpoint = `http://${host}/api/devices/${DEVICE_ID}/commands`;
const commandId = randomUUID();
const command = { id: commandId, action: 'SYNC_ALL', payload: {}, expires_in_seconds: 300 };
const postCommand = (body, cookie = PARENT_COOKIE, requestOrigin = origin) => fetch(endpoint, {
  method: 'POST', headers: { Cookie: cookie, Origin: requestOrigin, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});
assert.equal((await postCommand(command, OTHER_COOKIE)).status, 404);
assert.equal((await postCommand(command, PARENT_COOKIE, 'https://attacker.example')).status, 403);
assert.equal((await postCommand({ ...command, action: 'UNKNOWN' })).status, 400);
const queued = await postCommand(command);
assert.equal(queued.status, 202);
assert.equal((await queued.json()).status, 'PENDING');
assert.equal((await postCommand(command)).status, 202);
assert.equal((await postCommand({ ...command, action: 'LOCK_DEVICE' })).status, 409);
assert.equal((await fetch(endpoint, { headers: { Cookie: OTHER_COOKIE } })).status, 404);
const parent = connect('parent', { Cookie: PARENT_COOKIE, Origin: origin });
await once(parent, 'open');
assert.deepEqual(await parent.next(), { type: 'presence', online: false });
const device = connect('device', { Authorization: `Bearer ${DEVICE_TOKEN}` });
await once(device, 'open');
assert.deepEqual(await parent.next(), { type: 'presence', online: true });
const delivered = await device.next();
assert.equal(delivered.type, 'command');
assert.equal(delivered.id, commandId);
assert.equal(delivered.action, 'SYNC_ALL');
const policyUpdate = await fetch(`http://${host}/api/devices/${DEVICE_ID}/apps/com.example.game`, {
  method: 'PATCH', headers: { Cookie: PARENT_COOKIE, Origin: origin, 'Content-Type': 'application/json' },
  body: JSON.stringify({ daily_limit_min: 60 }),
});
assert.equal(policyUpdate.status, 200);
assert.deepEqual(await device.next(), { type: 'policy_updated', version: 2 });
assert.deepEqual(delivered.payload, {});
assert.ok(delivered.expires_at > Date.now());
device.send(JSON.stringify({ type: 'command_ack', id: commandId, status: 'EXECUTED' }));
assert.deepEqual(await parent.next(), { type: 'command_ack', id: commandId, status: 'EXECUTED' });
const history = await (await fetch(endpoint, { headers: { Cookie: PARENT_COOKIE } })).json();
assert.equal(history.items.find(c => c.id === '00000000-0000-4000-8000-000000000001').status, 'EXPIRED');
assert.equal(history.items.filter(c => c.id === commandId).length, 1);
assert.equal(history.items.find(c => c.id === commandId).status, 'EXECUTED');
const immediate = { id: randomUUID(), action: 'LOCK_DEVICE', payload: {}, expires_in_seconds: 300 };
assert.equal((await postCommand(immediate)).status, 202);
const live = await device.next();
assert.equal(live.id, immediate.id);
// Unacknowledged commands are replayed with the same ID on explicit resync.
device.send(JSON.stringify({ type: 'command_sync' }));
assert.equal((await device.next()).id, immediate.id);
device.send(JSON.stringify({ type: 'command_ack', id: immediate.id, status: 'FAILED', error: 'not supported' }));
assert.deepEqual(await parent.next(), { type: 'command_ack', id: immediate.id, status: 'FAILED', error: 'not supported' });
const payload = { battery: 90, charging: false, network: 'wifi', currentApp: 'example', screenTimeMin: 12, ts: Date.now() };
device.send(JSON.stringify({ type: 'status', payload }));
assert.deepEqual(await parent.next(), { type: 'status', payload });
const rtc = { type: 'rtc_state', payload: { state: 'READY', sessionId: 'publisher', trackName: 'screen' } };
device.send(JSON.stringify(rtc));
assert.deepEqual(await parent.next(), rtc);
device.send(JSON.stringify({ type: 'ping' }));
assert.deepEqual(await device.next(), { type: 'pong' });
const secondParent = connect('parent', { Cookie: PARENT2_COOKIE, Origin: origin });
await once(secondParent, 'open');
assert.deepEqual(await secondParent.next(), { type: 'presence', online: true });
const secondClosed = once(secondParent, 'close');
const signOut = await fetch(`http://${host}/api/auth/sign-out`, { method: 'POST', headers: { Cookie: PARENT2_COOKIE, Origin: origin } });
assert.equal(signOut.status, 200);
device.send(JSON.stringify({ type: 'status', payload }));
assert.deepEqual(await parent.next(), { type: 'status', payload });
assert.equal((await secondClosed)[0], 1008);
const parentClosed = once(parent, 'close');
const deviceClosed = once(device, 'close');
const wrongOwner = await fetch(`http://${host}/api/devices/${DEVICE_ID}`, { method: 'DELETE', headers: { Cookie: OTHER_COOKIE, Origin: origin } });
assert.equal(wrongOwner.status, 404);
const noOrigin = await fetch(`http://${host}/api/devices/${DEVICE_ID}`, { method: 'DELETE', headers: { Cookie: PARENT_COOKIE } });
assert.equal(noOrigin.status, 403);
const revoke = await fetch(`http://${host}/api/devices/${DEVICE_ID}`, { method: 'DELETE', headers: { Cookie: PARENT_COOKIE, Origin: origin } });
assert.equal(revoke.status, 204);
assert.equal((await parentClosed)[0], 1008);
assert.equal((await deviceClosed)[0], 1008);
await rejected(connect('device', { Authorization: `Bearer ${DEVICE_TOKEN}` }), 401);
clearTimeout(timer);
