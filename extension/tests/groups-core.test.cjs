'use strict';
/*
 * Groups as core wires them: the lock store's `within` (the container a request's entries belong
 * to: a group id, or null for the window section), the lock record's `group`, the snapshot's
 * `groups`, `groupId` and `lockGroup`, and two stores working on one data folder as two windows
 * do. A lock record without `group` (as 0.13.0 writes it) is a window-section lock. The fixture
 * is the one of locks.test.cjs: temp dirs, the CLI shim, the window map.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-groups-core-'));
process.env.LOCALAPPDATA = tmp;
process.env.XDG_DATA_HOME = tmp;
process.env.SB_CODE_USER_DIR = path.join(tmp, 'User');
const sessionsDir = path.join(tmp, 'sessions');
const projectsDir = path.join(tmp, 'projects');
fs.mkdirSync(sessionsDir);
fs.mkdirSync(path.join(projectsDir, 'proj'), { recursive: true });
process.env.SB_SESSIONS_DIR = sessionsDir;
process.env.SB_PROJECTS_DIR = projectsDir;
process.env.SB_HEARTBEAT_DIR = path.join(tmp, 'heartbeats');
process.env.SB_WINDOW_MAP = JSON.stringify({ [process.pid]: { windowId: 7, exthostPid: 4242 } });
process.env.PATH = path.join(__dirname, 'shim') + path.delimiter + process.env.PATH;
const core = require('../core.cjs');
const { createGroupsStore } = require('../groups.cjs');
const { writeJsonAtomic } = require('../notes.cjs');

const NL = String.fromCharCode(10);
const A = '11111111-2222-4333-8444-555555555555';   // live: the shim row runs under this process's pid
const B = '66666666-7777-4888-9999-000000000000';   // ended, transcript on disk
const G1 = '0a0a0a0a-1111-4111-8111-111111111111';
const G2 = '0b0b0b0b-2222-4222-8222-222222222222';
const G3 = '0c0c0c0c-3333-4333-8333-333333333333';
const transcript = (id) => path.join(projectsDir, 'proj', id + '.jsonl');
fs.writeFileSync(transcript(A), JSON.stringify({ type: 'ai-title', aiTitle: 'Live one', sessionId: A }) + NL);
fs.writeFileSync(transcript(B), JSON.stringify({ type: 'ai-title', aiTitle: 'Ended one', sessionId: B }) + NL);

const lock = (id) => path.join(core.LOCKS_DIR, id + '.json');
const record = (id) => JSON.parse(fs.readFileSync(lock(id), 'utf8'));
const strip = (rec) => { const out = Object.assign({}, rec); delete out.at; return out; };
const dataDir = path.dirname(core.LOCKS_DIR);
function agents(status) { process.env.SB_SHIM_AGENTS = JSON.stringify([{ sessionId: A, pid: process.pid, status, cwd: path.join(tmp, 'webapp'), name: 'me', kind: 'interactive' }]); }
function registry(status) { fs.writeFileSync(path.join(sessionsDir, process.pid + '.json'), JSON.stringify({ sessionId: A, status, statusUpdatedAt: Date.now() })); }
function reset() {
  for (const dir of [core.LOCKS_DIR, core.GROUPS_DIR, core.MEMBERS_DIR]) fs.rmSync(dir, { recursive: true, force: true });
}

test('the stores live next to the locks in the data folder', () => {
  assert.equal(core.GROUPS_DIR, path.join(dataDir, 'groups'));
  assert.equal(core.MEMBERS_DIR, path.join(dataDir, 'members'));
});

test('within: set is refused unless the session is in that container at write time; the record carries the group', () => {
  reset();
  core.setGroups({ op: 'create', id: G1, name: 'One', order: 0 });
  assert.throws(() => core.setLocks({ set: { [A]: 1 }, within: G1 }), (e) => e.code === 'invalid' && /not in that group/.test(e.message));
  assert.equal(fs.existsSync(lock(A)), false, 'a refused set writes nothing');
  core.setGroups({ op: 'move', sessionId: A, group: G1 });
  assert.deepEqual(core.setLocks({ set: { [A]: 1 }, within: G1.toUpperCase() }), { set: 1, moved: 0, cleared: 0 });
  assert.deepEqual(strip(record(A)), { slot: 1, group: G1 });
  assert.deepEqual(core.setLocks({ set: { [B]: 0 }, within: null }), { set: 1, moved: 0, cleared: 0 });
  assert.deepEqual(strip(record(B)), { slot: 0 }, 'a window-section lock has no group, as 0.13.0 writes it');
  assert.throws(() => core.setLocks({ set: { [B]: 0 }, within: G1 }), /not in that group/);
  assert.throws(() => core.setLocks({ set: { [A]: 0 }, within: null }), /not in that window section/);
  assert.throws(() => core.setLocks({ clear: [A], within: 'nope' }), (e) => e.code === 'invalid' && /within/.test(e.message));
  assert.throws(() => core.setLocks({ clear: [A], within: 3 }), /within/);
  assert.equal(core.lockGroupOf(record(A)), G1);
  assert.equal(core.lockGroupOf({ slot: 2, at: 1 }), null);
  assert.equal(core.lockGroupOf({ slot: 2, at: 1, group: 'x' }), null);
});

test('within: move and clear touch only a lock of that container; a lock without group is a window-section lock', () => {
  reset();
  core.setGroups({ op: 'create', id: G1, name: 'One', order: 0 });
  core.setGroups({ op: 'move', sessionId: A, group: G1 });
  core.setLocks({ set: { [A]: 1 }, within: G1 });
  writeJsonAtomic(fs, lock(B), { slot: 3, at: Date.now() });   // as a 0.13.0 window wrote it
  assert.deepEqual(core.setLocks({ move: { [A]: 4, [B]: 5 }, within: null }), { set: 0, moved: 1, cleared: 0 });
  assert.deepEqual([strip(record(A)), strip(record(B))], [{ slot: 1, group: G1 }, { slot: 5 }]);
  assert.deepEqual(core.setLocks({ move: { [A]: 2, [B]: 6 }, within: G1 }), { set: 0, moved: 1, cleared: 0 });
  assert.deepEqual([strip(record(A)), strip(record(B))], [{ slot: 2, group: G1 }, { slot: 5 }], 'a move keeps the group of the record');
  assert.deepEqual(core.setLocks({ clear: [A], within: null }), { set: 0, moved: 0, cleared: 0 }, 'a stale unlock planned for another container does nothing');
  assert.ok(fs.existsSync(lock(A)));
  assert.deepEqual(core.setLocks({ clear: [A], within: G1 }), { set: 0, moved: 0, cleared: 1 });
  assert.equal(fs.existsSync(lock(A)), false);
  assert.deepEqual(core.setLocks({ move: { [B]: 7 } }), { set: 0, moved: 1, cleared: 0 }, 'without within there is no container check');
  assert.deepEqual(strip(record(B)), { slot: 7 });
});

test('a move with a lock writes the membership, then the lock in the group; locks of another container are not moved', () => {
  reset();
  core.setGroups({ op: 'create', id: G1, name: 'One', order: 0 });
  writeJsonAtomic(fs, lock(B), { slot: 4, at: Date.now() });   // B holds a window-section place
  assert.deepEqual(core.setGroups({ op: 'move', sessionId: A, group: G1, lock: { slot: 0, move: { [B]: 1 } } }), { op: 'move', group: G1, locked: true });
  assert.deepEqual(strip(record(A)), { slot: 0, group: G1 });
  assert.deepEqual(strip(record(B)), { slot: 4 }, 'B is not in the group: its lock is left as it was');
  assert.throws(() => core.setGroups({ op: 'move', sessionId: A, group: G1, lock: { slot: 0, move: { nope: 1 } } }), (e) => e.code === 'invalid' && /not a session id/.test(e.message), 'the lock store checks the move entries before the membership is written');
  core.setGroups({ op: 'move', sessionId: A, group: null });
  assert.equal(fs.existsSync(lock(A)), false, 'out of the group without a lock: the old lock is cleared');
  assert.deepEqual(core.setGroups({ op: 'move', sessionId: A, group: null, lock: { slot: 2 } }), { op: 'move', group: null, locked: true }, 'dropped between rows of its window section');
  assert.deepEqual(strip(record(A)), { slot: 2 });
  core.setGroups({ op: 'move', sessionId: A, group: G1, lock: { slot: 0 } });
  core.setGroups({ op: 'delete', id: G1 });
  assert.throws(() => core.setLocks({ set: { [A]: 3 }, within: G1 }), /not in that group/, 'a lock planned on a group that is gone is refused');
  assert.deepEqual(strip(record(A)), { slot: 0, group: G1 }, 'and the old record is untouched');
});

test('snapshot: groups with member counts, groupId, lockSlot and lockGroup on the running row', async () => {
  reset();
  registry('idle'); agents('idle');
  core.setGroups({ op: 'create', id: G2, name: 'Second', order: 1 });
  core.setGroups({ op: 'create', id: G1, name: 'First', order: 0, assign: A });
  core.setGroups({ op: 'move', sessionId: B, group: G1 });
  core.setLocks({ set: { [A]: 0 }, within: G1 });
  let snap = await core.snapshot();
  assert.deepEqual(snap.groups, [
    { id: G1, name: 'First', order: 0, folded: false, members: 2 },
    { id: G2, name: 'Second', order: 1, folded: false, members: 0 },
  ], 'B is counted: an ended session with a transcript stays a member');
  let a = snap.sessions.find((s) => s.sessionId === A);
  assert.deepEqual([a.groupId, a.lockSlot, a.lockGroup], [G1, 0, G1]);
  // a 0.13.0 window rewrites the lock without its group: a window-section lock now
  writeJsonAtomic(fs, lock(A), { slot: 2, at: Date.now() });
  snap = await core.snapshot();
  a = snap.sessions.find((s) => s.sessionId === A);
  assert.deepEqual([a.groupId, a.lockSlot, a.lockGroup], [G1, 2, null], 'the row carries both; the page counts a lock only in its own container');
  core.setGroups({ op: 'move', sessionId: A, group: null });
  snap = await core.snapshot();
  a = snap.sessions.find((s) => s.sessionId === A);
  assert.deepEqual([a.groupId, a.lockSlot, a.lockGroup], [null, null, null]);
  assert.deepEqual(snap.groups.map((g) => [g.id, g.members]), [[G1, 1], [G2, 0]]);
  core.setGroups({ op: 'delete', id: G1 });
  snap = await core.snapshot();
  assert.deepEqual(snap.groups.map((g) => g.id), [G2]);
  assert.ok(fs.existsSync(path.join(core.MEMBERS_DIR, B + '.json')), 'the delete left the membership file; it counts as none');
});

test('two windows on one data folder: a create with assign in one while the other takes its snapshot loses nothing', async () => {
  reset();
  registry('idle'); agents('idle');
  const other = createGroupsStore({ fs, dataDir, writeJsonAtomic, setLocks: core.setLocks, checkLocks: core.checkLocks, transcriptGone: () => true });
  other.readGroups();                                        // the other window reads before the group exists
  core.setGroups({ op: 'create', id: G3, name: 'Shared', order: 0, assign: A });
  const theirs = other.snapshotGroups(new Set([A]), new Map());
  assert.equal(theirs.groupOf(A), G3);
  const snap = await core.snapshot();
  assert.deepEqual(snap.groups.map((g) => [g.id, g.members]), [[G3, 1]]);
  // the other window moves A to a group this window has never read: this window's next snapshot follows
  other.setGroups({ op: 'create', id: G2, name: 'Theirs', order: 1 });
  other.setGroups({ op: 'move', sessionId: A, group: G2, lock: { slot: 0 } });
  const next = await core.snapshot();
  const a = next.sessions.find((s) => s.sessionId === A);
  assert.deepEqual([a.groupId, a.lockSlot, a.lockGroup], [G2, 0, G2]);
  assert.deepEqual(next.groups.map((g) => [g.id, g.members]), [[G3, 0], [G2, 1]]);
});

test.after(() => { fs.rmSync(tmp, { recursive: true, force: true }); });
