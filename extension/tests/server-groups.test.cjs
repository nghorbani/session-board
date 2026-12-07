'use strict';
/*
 * The browser server's groups route and the `within` of its lock route: POST /api/groups takes
 * one op as a JSON body and answers what core did (a refusal is 400 and writes nothing; malformed
 * JSON 400; a body over the limit 413; no token 403); POST /api/locks passes `within` on, so a
 * lock planned for a group the session is not in is refused. server.cjs runs as a child on a free
 * port with a temp data dir; the token comes from the served page.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');

const A = '11111111-2222-4333-8444-555555555555';
const B = '66666666-7777-4888-9999-000000000000';
const G = '0a0a0a0a-1111-4111-8111-111111111111';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-server-groups-'));
const dataDir = process.platform === 'win32' ? path.join(tmp, 'SessionBoard') : path.join(tmp, 'session-board');
const file = (sub, id) => path.join(dataDir, sub, id + '.json');
const read = (sub, id) => { const rec = JSON.parse(fs.readFileSync(file(sub, id), 'utf8')); delete rec.at; return rec; };
const names = (sub) => { try { return fs.readdirSync(path.join(dataDir, sub)).sort(); } catch (_) { return []; } };
const freePort = () => new Promise((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });

let child = null;
let port = 0;
let token = '';

async function call(method, route, withToken, body) {
  const headers = {};
  if (withToken !== false) headers['x-board-token'] = token;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const r = await fetch('http://127.0.0.1:' + port + route, { method, headers, body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)) });
  return { status: r.status, body: await r.json() };
}

test.before(async () => {
  port = await freePort();
  fs.mkdirSync(path.join(tmp, 'sessions'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'projects'), { recursive: true });
  child = spawn(process.execPath, [path.join(__dirname, '..', '..', 'server.cjs')], {
    env: Object.assign({}, process.env, { SESSION_DASHBOARD_PORT: String(port), LOCALAPPDATA: tmp, XDG_DATA_HOME: tmp, SB_CODE_USER_DIR: path.join(tmp, 'User'), SB_SESSIONS_DIR: path.join(tmp, 'sessions'), SB_PROJECTS_DIR: path.join(tmp, 'projects'), SB_HEARTBEAT_DIR: path.join(tmp, 'heartbeats') }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((res, rej) => {
    let out = '';
    child.stdout.on('data', (d) => { out += d; if (/Session Board: http/.test(out)) res(); });
    child.stderr.on('data', (d) => { out += d; });
    child.on('exit', (code) => rej(new Error('server exited ' + code + ': ' + out)));
    setTimeout(() => rej(new Error('server did not start: ' + out)), 15000).unref();
  });
  const html = await (await fetch('http://127.0.0.1:' + port + '/')).text();
  token = (html.match(/name="board-token" content="([0-9a-f]+)"/) || [])[1] || '';
  assert.ok(token, 'the page carries the token');
});

test.after(async () => {
  if (child) child.kill();
  await new Promise((r) => setTimeout(r, 200));
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('POST /api/groups: create, move with a lock, rename, fold, order and delete, one op per request', async () => {
  let r = await call('POST', '/api/groups', true, { op: 'create', id: G, name: 'Release', order: 0 });
  assert.deepEqual([r.status, r.body], [200, { ok: true, op: 'create', created: 1, assigned: 0 }]);
  assert.deepEqual(read('groups', G), { id: G, name: 'Release', order: 0, folded: false });
  r = await call('POST', '/api/groups', true, { op: 'move', sessionId: A, group: G, lock: { slot: 0 } });
  assert.deepEqual([r.status, r.body], [200, { ok: true, op: 'move', group: G, locked: true }]);
  assert.deepEqual([read('members', A), read('locks', A)], [{ group: G }, { slot: 0, group: G }]);
  r = await call('POST', '/api/groups', true, { op: 'rename', id: G, name: 'Release 0.23' });
  assert.equal(r.status, 200);
  r = await call('POST', '/api/groups', true, { op: 'fold', id: G, folded: true });
  assert.equal(r.status, 200);
  r = await call('POST', '/api/groups', true, { op: 'order', orders: { [G]: 4 } });
  assert.deepEqual([r.status, r.body.changed], [200, 1]);
  assert.deepEqual(read('groups', G), { id: G, name: 'Release 0.23', order: 4, folded: true });
  r = await call('POST', '/api/groups', true, { op: 'delete', id: G });
  assert.deepEqual([r.status, r.body], [200, { ok: true, op: 'delete', deleted: 1 }]);
  assert.deepEqual(names('groups'), []);
  assert.deepEqual(names('members'), [A + '.json'], 'a delete leaves the membership; it counts as none');
});

test('POST /api/groups: a refusal is 400 and writes nothing; malformed JSON 400; oversized 413; no token 403; GET is not a route', async () => {
  const before = [names('groups'), names('members'), names('locks')];
  const bad = [
    { op: 'create', id: G, name: '', order: 0 },
    { op: 'create', id: 'nope', name: 'x', order: 0 },
    { op: 'create', id: G, name: 'a' + String.fromCharCode(0x202e) + 'b', order: 0 },
    { op: 'move', sessionId: B, group: G },
    { op: 'fly' },
  ];
  for (const body of bad) {
    const r = await call('POST', '/api/groups', true, body);
    assert.deepEqual([r.status, r.body.ok], [400, false], JSON.stringify(body));
  }
  let r = await call('POST', '/api/groups', true, '{"op":');
  assert.deepEqual([r.status, r.body.error], [400, 'invalid JSON']);
  r = await call('POST', '/api/groups', true, '[1]');
  assert.equal(r.status, 400);
  r = await call('POST', '/api/groups', true, JSON.stringify({ op: 'delete', id: G, pad: 'x'.repeat(70 * 1024) }));
  assert.equal(r.status, 413);
  r = await call('POST', '/api/groups', false, { op: 'create', id: G, name: 'x', order: 0 });
  assert.equal(r.status, 403);
  r = await call('GET', '/api/groups');
  assert.equal(r.status, 404);
  assert.deepEqual([names('groups'), names('members'), names('locks')], before, 'nothing written');
});

test('POST /api/locks passes within on: a lock for a group the session is not in is 400; null is the window section', async () => {
  let r = await call('POST', '/api/groups', true, { op: 'create', id: G, name: 'Again', order: 0 });
  assert.equal(r.status, 200);
  r = await call('POST', '/api/locks', true, { set: { [B]: 2 }, within: G });
  assert.deepEqual([r.status, /not in that group/.test(r.body.error)], [400, true]);
  assert.equal(fs.existsSync(file('locks', B)), false);
  r = await call('POST', '/api/locks', true, { set: { [B]: 2 }, within: null });
  assert.deepEqual([r.status, r.body], [200, { ok: true, set: 1, moved: 0, cleared: 0 }]);
  assert.deepEqual(read('locks', B), { slot: 2 });
  r = await call('POST', '/api/locks', true, { clear: [B], within: G });
  assert.deepEqual([r.status, r.body.cleared], [200, 0], 'an unlock planned for another container leaves the lock');
  r = await call('POST', '/api/locks', true, { clear: [B], within: 'x' });
  assert.equal(r.status, 400);
});

test('POST /api/groups: a folder that cannot be read is 503 and writes nothing; a change that lands part way is 500 and says what was written; POST /api/locks refuses an array body', async () => {
  const G2 = '0b0b0b0b-2222-4222-8222-222222222222';
  const G3 = '0c0c0c0c-3333-4333-8333-333333333333';
  const groupsDir = path.join(dataDir, 'groups');
  const membersDir = path.join(dataDir, 'members');
  fs.mkdirSync(groupsDir, { recursive: true });
  fs.mkdirSync(membersDir, { recursive: true });
  fs.renameSync(groupsDir, groupsDir + '.away');
  fs.writeFileSync(groupsDir, 'a file where the folder should be');
  try {
    const r = await call('POST', '/api/groups', true, { op: 'create', id: G2, name: 'Blocked', order: 1 });
    assert.deepEqual([r.status, /cannot be read right now/.test(r.body.error)], [503, true], JSON.stringify(r));
  } finally {
    fs.unlinkSync(groupsDir);
    fs.renameSync(groupsDir + '.away', groupsDir);
  }
  assert.equal(fs.existsSync(file('groups', G2)), false, 'nothing written');
  fs.renameSync(membersDir, membersDir + '.away');
  fs.writeFileSync(membersDir, 'a file where the folder should be');
  try {
    const r = await call('POST', '/api/groups', true, { op: 'create', id: G3, name: 'Half', order: 2, assign: A });
    assert.deepEqual([r.status, /the group was made, but the session was not put in it/.test(r.body.error)], [500, true], JSON.stringify(r));
    assert.equal(fs.existsSync(file('groups', G3)), true, 'the group file was written before the failure');
  } finally {
    fs.unlinkSync(membersDir);
    fs.renameSync(membersDir + '.away', membersDir);
  }
  const r = await call('POST', '/api/locks', true, '[1]');
  assert.deepEqual([r.status, r.body.error], [400, 'invalid JSON']);
});
