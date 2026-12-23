'use strict';
/*
 * Recycle context, the board side (recycle.cjs): turning the hook on and off in the user's
 * settings.json, keeping the installed hook current, what a row may ask for, and ending a request
 * nobody will answer. The hook itself is in recycle-hook.test.cjs.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createRecycle, MIN_TOKENS } = require('../recycle.cjs');
const hookApi = require('../recycle-hook.cjs');

const A = '11111111-2222-4333-8444-555555555555';
const B = '66666666-7777-4888-9999-000000000000';
const DEAD = 999999;
const EVENTS = ['ConfigChange', 'CwdChanged', 'FileChanged', 'PreCompact', 'SessionStart', 'Stop'];

function world(t, settings, opts) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-recycle-board-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const claudeDir = path.join(dir, 'claude'), dataDir = path.join(dir, 'data');
  fs.mkdirSync(claudeDir, { recursive: true });
  const file = path.join(claudeDir, 'settings.json');
  if (settings !== undefined) fs.writeFileSync(file, settings);
  const recycle = createRecycle(Object.assign({ dataDir, claudeDir, supported: true, nodeVersion: () => 'v22.0.0' }, opts));
  return { dir, dataDir, file, recycle, hook: path.join(dataDir, 'recycle', 'hook.cjs'), read: () => fs.readFileSync(file, 'utf8'), json: () => JSON.parse(fs.readFileSync(file, 'utf8')) };
}
const row = (extra) => Object.assign({ sessionId: A, pid: process.pid, status: 'idle', window: { id: 1 }, contextTokens: MIN_TOKENS, startedAt: Date.now() - 60000 }, extra);
const listen = (w, id) => hookApi.createStore(path.join(w.dataDir, 'recycle'), { patience: 0 }).markListening(id || A);

const MINE = JSON.stringify({ model: 'opus', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node mine.cjs' }] }], PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'x' }] }] }, env: { A: '1' } }, null, 2) + '\n';

test('turning on adds the six events next to the user\'s own hooks and keeps a copy; turning off gives the same file back', (t) => {
  const w = world(t, MINE);
  assert.deepEqual(w.recycle.state(), { on: false });
  w.recycle.turnOn();
  assert.deepEqual(w.recycle.state(), { on: true });
  const s = w.json();
  const ours = (ev) => w.json().hooks[ev].flatMap((g) => g.hooks).filter((h) => (h.args || []).some((a) => a.includes('recycle/hook.cjs')));
  for (const ev of EVENTS) assert.equal(ours(ev).length, 1, ev);
  assert.equal(s.hooks.Stop[0].hooks[0].command, 'node mine.cjs', 'the user\'s hook stays first');
  assert.equal(ours('FileChanged')[0].asyncRewake, true, 'this is what wakes an idle session');
  assert.deepEqual([s.model, s.env], ['opus', { A: '1' }]);
  assert.equal(fs.readFileSync(w.file + '.bak-session-board', 'utf8'), MINE);
  assert.equal(fs.readFileSync(w.hook, 'utf8'), fs.readFileSync(path.join(__dirname, '..', 'recycle-hook.cjs'), 'utf8'));
  w.recycle.turnOn();
  for (const ev of EVENTS) assert.equal(ours(ev).length, 1, 'twice is once: ' + ev);
  assert.deepEqual(w.recycle.turnOff(), { ok: true });
  assert.equal(w.read(), MINE);
  assert.deepEqual(w.recycle.state(), { on: false });
});

test('a data folder with a space, an umlaut and a $ in its path: the entry runs the hook, without a shell in between', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-recycle-path-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dataDir = path.join(dir, 'dev$HOME ü');
  const w = world(t, MINE, { dataDir });
  w.recycle.turnOn();
  assert.deepEqual(w.recycle.state(), { on: true });
  const h = w.json().hooks.SessionStart.flatMap((g) => g.hooks).find((x) => x.args);
  const r = require('child_process').spawnSync(h.command, h.args, { encoding: 'utf8', input: JSON.stringify({ session_id: A, hook_event_name: 'SessionStart', source: 'startup', cwd: dir }) });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(path.join(dataDir, 'recycle', 'listening', A + '.json')));
  w.recycle.turnOff();
  assert.equal(w.read(), MINE);
});

test('no settings file yet: on writes one, off leaves an empty object', (t) => {
  const w = world(t);
  w.recycle.turnOn();
  assert.deepEqual(Object.keys(w.json().hooks).sort(), EVENTS);
  w.recycle.turnOff();
  assert.deepEqual(w.json(), {});
});

test('a settings file that does not parse, or no node: refused, and nothing is written', (t) => {
  const broken = '{ "hooks": { // mine\n } }';
  const w = world(t, broken);
  assert.throws(() => w.recycle.turnOn(), /settings\.json does not parse/);
  assert.equal(w.read(), broken);
  assert.deepEqual(w.recycle.state(), { on: false });
  const n = world(t, MINE, { nodeVersion: () => null });
  assert.throws(() => n.recycle.turnOn(), /node/i);
  assert.equal(n.read(), MINE);
  assert.equal(fs.existsSync(n.hook), false);
});

test('with one of the guards missing from the file it counts as off, and turning on completes them', (t) => {
  const w = world(t, MINE);
  w.recycle.turnOn();
  const s = w.json();
  delete s.hooks.ConfigChange;                       // without this guard other sessions would not be safe
  fs.writeFileSync(w.file, JSON.stringify(s, null, 2));
  assert.deepEqual(w.recycle.state(), { on: false });
  assert.equal(w.recycle.request(row()).ok, false);
  w.recycle.turnOn();
  assert.deepEqual(w.recycle.state(), { on: true });
});

test('the user\'s editor puts a byte order mark in front of the file: it stays on, and turning on once more changes nothing', (t) => {
  const w = world(t, MINE);
  w.recycle.turnOn();
  fs.writeFileSync(w.file, '\uFEFF' + w.read());
  assert.deepEqual(w.recycle.state(), { on: true });
  const marked = w.read();
  w.recycle.turnOn();
  assert.equal(w.read(), marked);
  assert.deepEqual(w.recycle.state(), { on: true });
});

test('turning off is refused while a session is being recycled, and forgets which sessions listen', (t) => {
  const w = world(t, MINE);
  w.recycle.turnOn();
  listen(w);
  assert.equal(w.recycle.request(row()).ok, true);
  const off = w.recycle.turnOff();
  assert.equal(off.ok, false);
  assert.match(off.message, /being recycled/);
  assert.deepEqual(w.recycle.state(), { on: true });
  w.recycle.sweep([row({ pid: DEAD })], Date.now());                       // same process still runs: nothing changes
  assert.equal(w.recycle.turnOff().ok, false);
  w.recycle.sweep([], Date.now() + 61000);                                  // not taken within a minute
  assert.equal(w.recycle.turnOff().ok, true);
  w.recycle.turnOn();
  assert.match(w.recycle.rowState(row()).blocked, /next start/, 'its watch may have gone with the hooks');
});

test('the installed hook is replaced by the same or a newer version, never by an older board', (t) => {
  const w = world(t, MINE);
  w.recycle.refreshHook();
  assert.equal(fs.existsSync(w.hook), false, 'off: nothing is installed');
  w.recycle.turnOn();
  const own = fs.readFileSync(w.hook, 'utf8');
  fs.writeFileSync(w.hook, own.replace(/HOOK_VERSION = \d+/, 'HOOK_VERSION = 0') + '// old\n');
  w.recycle.refreshHook();
  assert.equal(fs.readFileSync(w.hook, 'utf8'), own);
  const newer = own.replace(/HOOK_VERSION = \d+/, 'HOOK_VERSION = 99');
  fs.writeFileSync(w.hook, newer);
  w.recycle.refreshHook();
  assert.equal(fs.readFileSync(w.hook, 'utf8'), newer);
});

test('settings of a board without the folder change event stay on and get it at the next start of the board, once; turning off still gives the user\'s file back', (t) => {
  const w = world(t, MINE);
  w.recycle.turnOn();
  const s = w.json();
  delete s.hooks.CwdChanged;                          // what 0.15.0 wrote
  fs.writeFileSync(w.file, JSON.stringify(s, null, 2) + '\n');
  const old = w.read();
  assert.deepEqual(w.recycle.state(), { on: true }, 'an update does not turn it off');
  w.recycle.refreshHook();
  const ours = () => w.json().hooks.CwdChanged.flatMap((g) => g.hooks).filter((h) => (h.args || []).some((a) => a.includes('recycle/hook.cjs')));
  assert.equal(ours().length, 1);
  assert.equal(ours()[0].asyncRewake, undefined, 'its output sets the watch, so the session waits for it');
  assert.equal(fs.readFileSync(w.file + '.bak-session-board', 'utf8'), old, 'a copy first');
  const done = w.read();
  w.recycle.refreshHook();
  assert.equal(w.read(), done, 'nothing more to add');
  assert.deepEqual(w.recycle.turnOff(), { ok: true });
  assert.equal(w.read(), MINE);
  w.recycle.refreshHook();
  assert.equal(w.read(), MINE, 'off stays off');
});

test('a settings file that cannot be changed right now leaves the hook on without the new event', (t) => {
  const w = world(t, MINE);
  w.recycle.turnOn();
  const s = w.json();
  delete s.hooks.CwdChanged;
  fs.writeFileSync(w.file, JSON.stringify(s));
  const now = w.read();
  fs.mkdirSync(w.file + '.bak-session-board.dir');
  fs.rmSync(w.file + '.bak-session-board');
  fs.renameSync(w.file + '.bak-session-board.dir', w.file + '.bak-session-board');   // a folder where the copy goes: the write throws
  assert.throws(() => w.recycle.refreshHook());
  assert.deepEqual([w.read() === now, w.recycle.state()], [true, { on: true }]);
  // the new hook is in place, so a session that starts now leaves a good mark, but nothing sets its watch again after a folder change
  listen(w);
  assert.match(w.recycle.rowState(row()).blocked, /while it works.*Turn On Recycle Context/);
  assert.equal(w.recycle.request(row()).ok, false);
  assert.equal(w.recycle.rowState(row({ status: 'busy' })).blocked, null);
  fs.rmdirSync(w.file + '.bak-session-board');
  w.recycle.refreshHook();
  assert.match(w.recycle.rowState(row()).blocked, /next start/, 'the event is in, but the session may have changed its folder before: its old mark says nothing');
  listen(w);
  assert.equal(w.recycle.rowState(row()).blocked, null, 'a mark from now on counts');
});

test('old marks that cannot be removed leave the update open, so the next try removes them before the event counts as in', (t) => {
  const w = world(t, MINE);
  w.recycle.turnOn();
  const s = w.json();
  delete s.hooks.CwdChanged;
  fs.writeFileSync(w.file, JSON.stringify(s));
  listen(w);
  const held = t.mock.method(fs, 'rmSync', () => { throw Object.assign(new Error('in use'), { code: 'EPERM' }); });
  assert.throws(() => w.recycle.refreshHook(), /in use/);
  held.mock.restore();
  assert.equal(w.json().hooks.CwdChanged, undefined);
  w.recycle.refreshHook();
  assert.match(w.recycle.rowState(row()).blocked, /next start/, 'the old mark is gone');
});

/** What 0.15.0 wrote, and `act` once while the board brings it up to date: after the old marks went, before settings.json is written. */
function duringUpdate(t, act) {
  const w = world(t, MINE);
  w.recycle.turnOn();
  const s = w.json();
  delete s.hooks.CwdChanged;
  fs.writeFileSync(w.file, JSON.stringify(s, null, 2) + '\n');
  const rm = fs.rmSync;
  let done = false;
  const spy = t.mock.method(fs, 'rmSync', (...args) => {
    rm.apply(fs, args);
    if (!done && String(args[0]).endsWith('listening')) { done = true; act(w); }
  });
  w.recycle.refreshHook();
  spy.mock.restore();
  assert.ok(done);
  return w;
}

test('another window turns it off while this one brings the hook up to date: it stays off', (t) => {
  const w = duringUpdate(t, (x) => {
    const other = createRecycle({ dataDir: x.dataDir, claudeDir: path.dirname(x.file), supported: true, nodeVersion: () => 'v22.0.0' });
    assert.deepEqual(other.turnOff(), { ok: true });
  });
  assert.deepEqual(w.recycle.state(), { on: false });
  assert.equal(w.read(), MINE);
});

test('a session that starts while the hook is brought up to date is not taken for one that listens to folder changes', (t) => {
  const w = duringUpdate(t, (x) => listen(x));
  assert.ok(w.json().hooks.CwdChanged);
  assert.match(w.recycle.rowState(row()).blocked, /next start/);
  listen(w);
  assert.equal(w.recycle.rowState(row()).blocked, null, 'a mark from now on counts');
});

test('a settings file that cannot be read for a moment does not count as off, then or later; turning on once more keeps the marks', (t) => {
  const w = world(t, MINE);
  w.recycle.turnOn();
  listen(w);
  assert.equal(w.recycle.rowState(row()).blocked, null);
  fs.writeFileSync(w.file, w.read() + '\n');                               // changed, so it is read again
  const read = fs.readFileSync;
  const held = t.mock.method(fs, 'readFileSync', (file, ...rest) => {
    if (String(file) === w.file) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return read.call(fs, file, ...rest);
  });
  assert.deepEqual(w.recycle.state(), { on: true }, 'the last answer holds');
  held.mock.restore();
  assert.deepEqual(w.recycle.state(), { on: true });
  w.recycle.turnOn();
  w.recycle.turnOn();
  assert.equal(w.recycle.rowState(row()).blocked, null, 'nothing was missing, so the watches are still there');
});

test('a session that started under an older hook is offered a recycle only while it works, and the refusal says so', (t) => {
  const w = world(t, MINE);
  w.recycle.turnOn();
  const file = path.join(w.dataDir, 'recycle', 'listening', A + '.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ at: Date.now() }));
  assert.match(w.recycle.rowState(row()).blocked, /while it works.*folder/);
  assert.equal(w.recycle.rowState(row({ status: 'busy' })).blocked, null);
  listen(w);
  assert.equal(w.recycle.rowState(row()).blocked, null, 'its next folder change sets the watch again');
});

test('what a row may ask for: each refusal says why, and an unsupported platform has no state at all', (t) => {
  const w = world(t, MINE);
  w.recycle.turnOn();
  listen(w);
  const blocked = (extra) => w.recycle.rowState(row(extra)).blocked;
  assert.equal(blocked(), null);
  assert.match(blocked({ contextTokens: MIN_TOKENS - 1 }), /120k/);
  assert.match(blocked({ contextTokens: null }), /120k/);
  assert.match(blocked({ status: 'waiting' }), /answer/);
  assert.match(blocked({ window: null }), /VS Code/);
  assert.match(blocked({ sessionId: B }), /next start/, 'it does not listen');
  assert.equal(blocked({ sessionId: B, status: 'busy' }), null, 'a busy one takes the request when its turn ends');
  assert.match(blocked({ startedAt: Date.now() + 60000 }), /next start/, 'the mark is from an earlier process of this session');
  const r = w.recycle.request(row({ status: 'waiting' }));
  assert.deepEqual([r.ok, /answer/.test(r.message)], [false, true], 'the request checks for itself');
  const mac = world(t, MINE, { supported: false });
  assert.equal(mac.recycle.state(), null);
  assert.equal(mac.recycle.rowState(row()), null);
  assert.throws(() => mac.recycle.turnOn(), /Windows/);
});

test('a request file that cannot be read is not gone: only a missing one is', (t) => {
  const w = world(t, MINE);
  w.recycle.turnOn();
  listen(w);
  assert.equal(w.recycle.requestGone(A), true);
  w.recycle.request(row());
  assert.equal(w.recycle.requestGone(A), false);
  fs.writeFileSync(hookApi.createStore(path.join(w.dataDir, 'recycle')).requestFile(A), '{"id": "half');
  assert.equal(w.recycle.requestOf(A), null);
  assert.equal(w.recycle.requestGone(A), false);
});

test('a request shows on its row from the click to its end; a failure shows with its reason for half an hour', (t) => {
  const w = world(t, MINE);
  w.recycle.turnOn();
  listen(w);
  const r = w.recycle.request(row());
  assert.equal(r.ok, true);
  assert.equal(w.recycle.rowState(row()).phase, 'requested');
  assert.deepEqual(w.recycle.request(row()).ok, false, 'one at a time');
  assert.equal(w.recycle.requestOf(A).id, r.id);
  w.recycle.sweep([row()], Date.now() + 61000);
  const failed = w.recycle.rowState(row());
  assert.deepEqual([failed.phase, failed.reason, failed.blocked], ['failed', 'the session did not take the request; click again while it works', null]);
  assert.equal(w.recycle.rowState(row({ pid: process.ppid })).phase, null, 'another process of the session starts clean');
  assert.equal(w.recycle.rowState(row(), Date.now() + 31 * 60000).phase, null);
});

test('a session stopped while it saves gives its request up, so its next task does not end with a checkpoint', (t) => {
  const w = world(t, MINE);
  const store = hookApi.createStore(path.join(w.dataDir, 'recycle'), { patience: 0 });
  store.createRequest(A, { pid: process.pid });
  store.setPhase(A, store.readRequest(A), 'saving', {});
  w.recycle.sweep([row({ status: 'busy' })], Date.now() + 30000);
  assert.equal(store.readRequest(A).phase, 'saving');
  w.recycle.sweep(null, Date.now() + 30000);
  assert.equal(store.readRequest(A).phase, 'saving', 'a failed poll: nobody knows whether it is idle');
  w.recycle.sweep([row()], Date.now() + 30000);
  assert.deepEqual([store.readRequest(A).phase, store.readRequest(A).manual], ['failed', false]);
});

test('a session that does not listen yet is told apart from one that cannot be recycled', (t) => {
  const w = world(t, MINE);
  w.recycle.turnOn();
  assert.equal(w.recycle.request(row()).code, 'later');
  listen(w);
  assert.equal(w.recycle.request(row({ status: 'waiting' })).code, 'blocked');
});

test('a sweep ends the request of a dead process and cleans the folder it held', (t) => {
  const w = world(t, MINE);
  const store = hookApi.createStore(path.join(w.dataDir, 'recycle'), { patience: 0 });
  const localFile = path.join(w.dir, 'p', '.claude', 'settings.local.json');
  store.createRequest(A, { pid: DEAD });
  store.setPhase(A, store.readRequest(A), 'compacting', {});
  store.takeLock(localFile, { sessionId: A, pid: DEAD, normal: 'auto' }, 0);
  store.setLimit(localFile, hookApi.LOW, false);
  const now = Date.now();
  w.recycle.sweep([], now);
  assert.equal(store.readRequest(A).phase, 'failed');
  assert.equal(store.readRequest(A).manual, false, 'nothing to restore into');
  assert.equal(store.limitIn(localFile).value, 'auto', 'first the undo');
  w.recycle.sweep([], now + 1000);
  assert.equal(store.limitIn(localFile).value, 'auto', 'time for every session to load it');
  w.recycle.sweep([], now + 4000);
  assert.equal(fs.existsSync(localFile), false);
  assert.equal(store.readLock(localFile), null);
});

test('a live session that did not compact in time keeps its checkpoint for a compact by hand', (t) => {
  const w = world(t, MINE);
  const store = hookApi.createStore(path.join(w.dataDir, 'recycle'), { patience: 0 });
  store.createRequest(A, { pid: process.pid });
  store.setPhase(A, store.readRequest(A), 'compacting', { checkpoint: 'x.md' });
  w.recycle.sweep([row()], Date.now() + 6 * 60000);
  const req = store.readRequest(A);
  assert.deepEqual([req.phase, req.manual, req.reason], ['failed', true, 'the session did not compact']);
});

test('a sweep never writes over a request the hook moved on after the sweep read it', (t) => {
  const w = world(t, MINE);
  const store = hookApi.createStore(path.join(w.dataDir, 'recycle'), { patience: 0 });
  store.createRequest(A, { pid: process.pid });
  store.setPhase(A, store.readRequest(A), 'saving', {});
  const expired = hookApi.expired;
  t.after(() => { hookApi.expired = expired; });
  hookApi.expired = (req, o) => {                                          // the hook's Stop finishes between the sweep's read and its write
    store.setPhase(A, store.readRequest(A), 'compacting', { checkpoint: 'x.md' });
    return expired(req, o);
  };
  w.recycle.sweep([row()], Date.now() + 30000);                             // idle for half a minute while it should save
  const req = store.readRequest(A);
  assert.deepEqual([req.phase, req.checkpoint], ['compacting', 'x.md']);
  hookApi.expired = expired;
  w.recycle.sweep([row()], Date.now() + 30000);
  assert.equal(store.readRequest(A).phase, 'compacting', 'and its own phase has its own time');
});

test('a checkpoint that waits for a compact by hand says so on the row, in every window, for as long as it can come back', (t) => {
  const w = world(t, MINE);
  w.recycle.turnOn();
  const store = hookApi.createStore(path.join(w.dataDir, 'recycle'), { patience: 0 });
  store.createRequest(A, { pid: process.pid });
  store.setPhase(A, store.readRequest(A), 'failed', { reason: 'the session did not compact', manual: true, checkpoint: 'x.md' });
  const now = Date.now();
  assert.equal(w.recycle.rowState(row(), now).reason, 'the session did not compact; its checkpoint is saved: run /compact in the session within 10 min and it comes back');
  assert.match(w.recycle.rowState(row(), now + 9.5 * 60000).reason, /within 1 min/);
  assert.equal(w.recycle.rowState(row(), now + 11 * 60000).reason, 'the session did not compact');
  store.setPhase(A, store.readRequest(A), 'failed', { manual: false });   // it went on working: the checkpoint is out of date
  assert.equal(w.recycle.rowState(row(), now).reason, 'the session did not compact');
});
