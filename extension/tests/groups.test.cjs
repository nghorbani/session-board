'use strict';
/*
 * The groups store (groups.cjs) on a temp folder: groups/<id>.json and members/<sessionId>.json,
 * one request per gesture, every request checked whole before the first write, locks only
 * through the setLocks it is given. Failed reads keep the last good result and delete nothing;
 * a group file that does not parse is skipped, never removed; a membership goes only with its
 * session (not running, no transcript) or by a move out of the group.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { writeJsonAtomic } = require('../notes.cjs');
const groupsModule = require('../groups.cjs');

const G1 = '0a0a0a0a-1111-4111-8111-111111111111';
const G2 = '0b0b0b0b-2222-4222-8222-222222222222';
const G3 = '0c0c0c0c-3333-4333-8333-333333333333';
const S1 = '11111111-2222-4333-8444-555555555555';
const S2 = '66666666-7777-4888-9999-000000000000';
const S3 = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

/** A store on a fresh temp folder, with recording stand-ins for the lock store and the transcript look-up. */
function fixture(opts) {
  opts = opts || {};
  const dataDir = opts.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'sb-groups-'));
  const calls = [];
  const logs = [];
  const gone = opts.gone || new Set();
  const fsx = opts.fs || fs;
  const store = groupsModule.createGroupsStore({
    fs: fsx,
    dataDir,
    writeJsonAtomic,
    checkLocks: (req) => { calls.push(['checkLocks', req]); if (opts.checkLocks) opts.checkLocks(req); },
    setLocks: (req) => { calls.push(['setLocks', req]); if (opts.setLocks) return opts.setLocks(req); return { set: 0, moved: 0, cleared: 0 }; },
    transcriptGone: (id) => gone.has(id),
    log: (line) => logs.push(line),
    now: () => 1000,
  });
  const groupFile = (id) => path.join(dataDir, 'groups', id + '.json');
  const memberFile = (id) => path.join(dataDir, 'members', id + '.json');
  const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
  const names = (sub) => { try { return fs.readdirSync(path.join(dataDir, sub)).sort(); } catch (_) { return []; } };
  return { store, dataDir, calls, logs, gone, groupFile, memberFile, read, names };
}

test('create writes one group file; ids are stored in lower case, names trimmed', () => {
  const f = fixture();
  const r = f.store.setGroups({ op: 'create', id: G1.toUpperCase(), name: '  Release 0.23  ', order: 2 });
  assert.deepEqual(r, { op: 'create', created: 1, assigned: 0 });
  assert.deepEqual(f.read(f.groupFile(G1)), { id: G1, name: 'Release 0.23', order: 2, folded: false, at: 1000 });
  assert.deepEqual(f.names('members'), [], 'a create without assign writes no membership');
  assert.deepEqual(f.calls, [], 'and touches no lock');
  const read = f.store.readGroups();
  assert.equal(read.ok, true);
  assert.deepEqual(read.groups.get(G1), { id: G1, name: 'Release 0.23', order: 2, folded: false, at: 1000 });
});

test('create with assign puts the session in the new group and clears its old lock in the same request', () => {
  const f = fixture();
  const r = f.store.setGroups({ op: 'create', id: G1, name: 'Topic', order: 0, assign: S1.toUpperCase() });
  assert.deepEqual(r, { op: 'create', created: 1, assigned: 1 });
  assert.deepEqual(f.read(f.memberFile(S1)), { group: G1, at: 1000 });
  assert.deepEqual(f.calls, [['setLocks', { clear: [S1] }]], 'a change of group by the menu clears the lock');
});

test('every refusal comes before the first write, with code invalid', () => {
  const f = fixture();
  const bad = [
    [null, /object/],
    [[], /object/],
    [{ op: 'nope' }, /op/],
    [{ op: 'create', id: 'not-a-uuid', name: 'x', order: 0 }, /group id/],
    [{ op: 'create', id: G1, name: '', order: 0 }, /name/],
    [{ op: 'create', id: G1, name: '   ', order: 0 }, /name/],
    [{ op: 'create', id: G1, name: 'x'.repeat(61), order: 0 }, /60/],
    [{ op: 'create', id: G1, name: 'bell' + String.fromCharCode(7), order: 0 }, /control/],
    [{ op: 'create', id: G1, name: 'evil' + String.fromCharCode(0x202e) + 'txt', order: 0 }, /control/],
    [{ op: 'create', id: G1, name: 'zero' + String.fromCharCode(0x200b) + 'width', order: 0 }, /control/],
    [{ op: 'create', id: G1, name: 42, order: 0 }, /name/],
    [{ op: 'create', id: G1, name: 'x', order: 1.5 }, /order/],
    [{ op: 'create', id: G1, name: 'x', order: -1 }, /order/],
    [{ op: 'create', id: G1, name: 'x', order: '1' }, /order/],
    [{ op: 'create', id: G1, name: 'x', order: 0, assign: 'nope' }, /session id/],
    [{ op: 'rename', id: G1, name: '' }, /name/],
    [{ op: 'fold', id: G1, folded: 'yes' }, /folded/],
    [{ op: 'order', orders: [] }, /orders/],
    [{ op: 'order', orders: { nope: 1 } }, /group id/],
    [{ op: 'order', orders: { [G1]: 'x' } }, /order/],
    [{ op: 'delete', id: 'nope' }, /group id/],
    [{ op: 'move', sessionId: 'nope', group: G1 }, /session id/],
    [{ op: 'move', sessionId: S1, group: 'nope' }, /group id/],
    [{ op: 'move', sessionId: S1, group: G1, lock: 'x' }, /lock/],
    [{ op: 'move', sessionId: S1, group: G1, lock: { slot: -2 } }, /slot/],
    [{ op: 'move', sessionId: S1, group: G1, lock: { slot: 0, move: [] } }, /move/],
  ];
  for (const [req, re] of bad) {
    assert.throws(() => f.store.setGroups(req), (e) => e.code === 'invalid' && re.test(e.message), JSON.stringify(req));
  }
  assert.deepEqual(f.names('groups'), []);
  assert.deepEqual(f.names('members'), []);
  assert.deepEqual(f.calls, []);
});

test('a name of exactly 60 characters (counted as characters, not UTF-16 units) is taken', () => {
  const f = fixture();
  const sixty = String.fromCodePoint(0x1f600).repeat(60);
  f.store.setGroups({ op: 'create', id: G1, name: sixty, order: 0 });
  assert.equal(f.read(f.groupFile(G1)).name, sixty);
  assert.throws(() => f.store.setGroups({ op: 'create', id: G2, name: sixty + 'x', order: 0 }), /60/);
});

test('create refuses an id that exists, a 51st group, and an assign or move to a group that is not there', () => {
  const f = fixture();
  f.store.setGroups({ op: 'create', id: G1, name: 'One', order: 0 });
  assert.throws(() => f.store.setGroups({ op: 'create', id: G1, name: 'Again', order: 1 }), (e) => e.code === 'invalid' && /exists/.test(e.message));
  assert.equal(f.read(f.groupFile(G1)).name, 'One', 'the first group is untouched');
  for (let i = 1; i < 50; i++) f.store.setGroups({ op: 'create', id: '0d0d0d0d-0000-4000-8000-' + String(i).padStart(12, '0'), name: 'g' + i, order: i });
  assert.throws(() => f.store.setGroups({ op: 'create', id: G2, name: 'fifty-one', order: 51 }), (e) => e.code === 'invalid' && /50/.test(e.message));
  assert.equal(fs.existsSync(f.groupFile(G2)), false);
  assert.throws(() => f.store.setGroups({ op: 'move', sessionId: S1, group: G3 }), (e) => e.code === 'invalid' && /no such group/.test(e.message));
  assert.equal(fs.existsSync(f.memberFile(S1)), false);
  assert.deepEqual(f.calls, []);
});

test('rename, fold and order change their field and keep the rest; a missing group is refused for rename and fold', () => {
  const f = fixture();
  f.store.setGroups({ op: 'create', id: G1, name: 'One', order: 0 });
  f.store.setGroups({ op: 'create', id: G2, name: 'Two', order: 1 });
  assert.deepEqual(f.store.setGroups({ op: 'rename', id: G1, name: ' Uno ' }), { op: 'rename', changed: 1 });
  assert.deepEqual(f.store.setGroups({ op: 'fold', id: G1, folded: true }), { op: 'fold', changed: 1 });
  assert.deepEqual(f.read(f.groupFile(G1)), { id: G1, name: 'Uno', order: 0, folded: true, at: 1000 });
  assert.deepEqual(f.store.setGroups({ op: 'order', orders: { [G1]: 5, [G2]: 4, [G3]: 9 } }), { op: 'order', changed: 2 }, 'a group deleted elsewhere is skipped');
  assert.equal(f.read(f.groupFile(G1)).order, 5);
  assert.equal(f.read(f.groupFile(G2)).order, 4);
  assert.equal(fs.existsSync(f.groupFile(G3)), false, 'order never creates a group');
  assert.throws(() => f.store.setGroups({ op: 'rename', id: G3, name: 'x' }), (e) => e.code === 'invalid' && /no such group/.test(e.message));
  assert.throws(() => f.store.setGroups({ op: 'fold', id: G3, folded: false }), (e) => e.code === 'invalid' && /no such group/.test(e.message));
});

test('groups are listed by order, then name, then id', () => {
  const f = fixture();
  f.store.setGroups({ op: 'create', id: G3, name: 'b', order: 1 });
  f.store.setGroups({ op: 'create', id: G2, name: 'a', order: 1 });
  f.store.setGroups({ op: 'create', id: G1, name: 'z', order: 0 });
  const list = groupsModule.groupList(f.store.readGroups().groups);
  assert.deepEqual(list.map((g) => g.id), [G1, G2, G3]);
  f.store.setGroups({ op: 'rename', id: G3, name: 'a' });
  assert.deepEqual(groupsModule.groupList(f.store.readGroups().groups).map((g) => g.id), [G1, G2, G3], 'same order and name: by id');
});

test('delete removes the group file and nothing else; its members count as none', () => {
  const f = fixture();
  f.store.setGroups({ op: 'create', id: G1, name: 'One', order: 0, assign: S1 });
  f.calls.length = 0;
  assert.deepEqual(f.store.setGroups({ op: 'delete', id: G1 }), { op: 'delete', deleted: 1 });
  assert.equal(fs.existsSync(f.groupFile(G1)), false);
  assert.deepEqual(f.read(f.memberFile(S1)), { group: G1, at: 1000 }, 'the member file stays: cleaning it could unlink a newer membership written by another window');
  assert.deepEqual(f.calls, [], 'and no lock is touched');
  const snap = f.store.snapshotGroups(new Set([S1]), new Map());
  assert.deepEqual(snap.groups, []);
  assert.equal(snap.groupOf(S1), null, 'a membership whose group is not there counts as none');
  assert.deepEqual(f.store.setGroups({ op: 'delete', id: G1 }), { op: 'delete', deleted: 0 }, 'deleting a group that is gone is not an error');
});

test('move: the member file first, then the lock through setLocks with within; checked before any write', () => {
  const f = fixture();
  f.store.setGroups({ op: 'create', id: G1, name: 'One', order: 0 });
  const r = f.store.setGroups({ op: 'move', sessionId: S1.toUpperCase(), group: G1, lock: { slot: 1, move: { [S2]: 2 } } });
  assert.deepEqual(r, { op: 'move', group: G1, locked: true });
  assert.deepEqual(f.read(f.memberFile(S1)), { group: G1, at: 1000 });
  assert.deepEqual(f.calls, [
    ['checkLocks', { set: { [S1]: 1 }, move: { [S2]: 2 }, within: G1 }],
    ['setLocks', { set: { [S1]: 1 }, move: { [S2]: 2 }, within: G1 }],
  ]);
  f.calls.length = 0;
  assert.deepEqual(f.store.setGroups({ op: 'move', sessionId: S1, group: null }), { op: 'move', group: null, locked: false });
  assert.equal(fs.existsSync(f.memberFile(S1)), false, 'out of its group: no member file');
  assert.deepEqual(f.calls, [['setLocks', { clear: [S1] }]], 'without a lock the old one is cleared');
  f.calls.length = 0;
  assert.deepEqual(f.store.setGroups({ op: 'move', sessionId: S2, group: null }), { op: 'move', group: null, locked: false }, 'a session in no group can be moved to none');
});

test('move: a lock the lock store refuses stops the move before the member file is written', () => {
  const f = fixture({ checkLocks: () => { throw Object.assign(new Error('not a slot: 99999'), { code: 'invalid' }); } });
  f.store.setGroups({ op: 'create', id: G1, name: 'One', order: 0 });
  assert.throws(() => f.store.setGroups({ op: 'move', sessionId: S1, group: G1, lock: { slot: 3 } }), (e) => e.code === 'invalid' && /not a slot/.test(e.message));
  assert.equal(fs.existsSync(f.memberFile(S1)), false);
  assert.deepEqual(f.calls.map((c) => c[0]), ['checkLocks']);
});

test('a failure part way says what was written and what was not', () => {
  // setLocks fails after the member file was written
  const a = fixture({ setLocks: () => { throw new Error('EPERM: disk said no'); } });
  a.store.setGroups({ op: 'create', id: G1, name: 'One', order: 0 });
  assert.throws(() => a.store.setGroups({ op: 'move', sessionId: S1, group: G1, lock: { slot: 0 } }), (e) => e.partial === true && /moved to the group, but the lock was not written/.test(e.message) && /EPERM/.test(e.message));
  assert.deepEqual(a.read(a.memberFile(S1)), { group: G1, at: 1000 }, 'what was written stays written');
  assert.throws(() => a.store.setGroups({ op: 'move', sessionId: S1, group: null }), (e) => e.partial === true && /out of its group, but the old lock was not cleared/.test(e.message));
  assert.equal(fs.existsSync(a.memberFile(S1)), false);

  // the member file of a create with assign fails after the group file was written
  let failMembers = false;
  const fsx = Object.assign({}, fs, {
    writeFileSync: (file, ...rest) => {
      if (failMembers && String(file).includes(path.sep + 'members' + path.sep)) throw Object.assign(new Error('EACCES: members'), { code: 'EACCES' });
      return fs.writeFileSync(file, ...rest);
    },
  });
  const b = fixture({ fs: fsx });
  failMembers = true;
  assert.throws(() => b.store.setGroups({ op: 'create', id: G2, name: 'Two', order: 0, assign: S2 }), (e) => e.partial === true && /group was made, but the session was not put in it/.test(e.message));
  assert.equal(b.read(b.groupFile(G2)).name, 'Two');
  assert.equal(fs.existsSync(b.memberFile(S2)), false);
  assert.deepEqual(b.names('members'), [], 'no temp file left behind');
  assert.deepEqual(b.calls, [], 'no lock touched once the membership failed');

  // a first write that fails is no partial failure: nothing was written
  failMembers = false;
  const c = fixture({ fs: Object.assign({}, fs, { writeFileSync: () => { throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); } }) });
  assert.throws(() => c.store.setGroups({ op: 'create', id: G3, name: 'Three', order: 0 }), (e) => !e.partial && /ENOSPC/.test(e.message));
});

test('a group file that does not parse is skipped, logged once and never deleted; its members count as none', () => {
  const f = fixture();
  f.store.setGroups({ op: 'create', id: G1, name: 'One', order: 0, assign: S1 });
  fs.writeFileSync(f.groupFile(G2), '{ not json');
  fs.writeFileSync(path.join(f.dataDir, 'groups', 'notes.txt'), 'stray');
  fs.writeFileSync(f.memberFile(S2), JSON.stringify({ group: G2, at: 5 }));
  const r1 = f.store.readGroups();
  const r2 = f.store.readGroups();
  assert.equal(r1.ok, true);
  assert.deepEqual([...r2.groups.keys()], [G1]);
  assert.equal(fs.existsSync(f.groupFile(G2)), true, 'never deleted');
  assert.equal(f.logs.filter((l) => l.includes(G2)).length, 1, 'logged once, not at every poll');
  const snap = f.store.snapshotGroups(new Set([S1, S2]), new Map());
  assert.equal(snap.groupOf(S2), null);
  assert.equal(snap.groupOf(S1), G1);
  assert.equal(fs.existsSync(f.memberFile(S2)), true, 'nor its member file');
});

test('a folder that cannot be read keeps the last good result, and reconcile deletes nothing on it', () => {
  let failGroups = false;
  let failMembers = false;
  const fsx = Object.assign({}, fs, {
    readdirSync: (dir, ...rest) => {
      if (failGroups && String(dir).endsWith(path.sep + 'groups')) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
      if (failMembers && String(dir).endsWith(path.sep + 'members')) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return fs.readdirSync(dir, ...rest);
    },
  });
  const f = fixture({ fs: fsx });
  f.store.setGroups({ op: 'create', id: G1, name: 'One', order: 0, assign: S1 });
  f.store.readGroups();
  failGroups = true;
  const r = f.store.readGroups();
  assert.equal(r.ok, false);
  assert.deepEqual([...r.groups.keys()], [G1], 'the last good groups');
  const snapA = f.store.snapshotGroups(new Set([S1]), new Map());
  assert.equal(snapA.groupOf(S1), G1, 'members of the last good groups still show in them');
  assert.deepEqual(snapA.groups.map((g) => g.id), [G1]);
  failGroups = false;
  f.gone.add(S1);
  failMembers = true;
  const snapB = f.store.snapshotGroups(new Set(), new Map());
  assert.equal(snapB.groupOf(S1), G1, 'the last good memberships');
  assert.equal(fs.existsSync(f.memberFile(S1)), true, 'a failed members read deletes nothing, even for a session that is gone');
  failMembers = false;
  f.store.snapshotGroups(new Set(), new Map());
  assert.equal(fs.existsSync(f.memberFile(S1)), false, 'once read again, a session that is gone loses its membership');
});

test('a folder that does not exist yet is no failure: no groups', () => {
  const f = fixture();
  const r = f.store.readGroups();
  assert.equal(r.ok, true);
  assert.equal(r.groups.size, 0);
  assert.equal(f.store.readMembers().ok, true);
});

test('reconcile keeps a membership while its session runs, has a transcript, or is archived; never for a missing group', () => {
  const f = fixture();
  f.store.setGroups({ op: 'create', id: G1, name: 'One', order: 0 });
  for (const s of [S1, S2, S3]) f.store.setGroups({ op: 'move', sessionId: s, group: G1 });
  fs.writeFileSync(f.memberFile('0e0e0e0e-4444-4444-8444-444444444444'), JSON.stringify({ group: G2, at: 7 }));
  f.gone.add(S1);   // running: kept
  f.gone.add(S2);   // in the file index: kept
  // S3: not running, not indexed, transcript on disk (as for an archived session the board stowed): kept
  const snap = f.store.snapshotGroups(new Set([S1]), new Map([[S2, 'x.jsonl']]));
  assert.deepEqual(snap.groups.map((g) => [g.id, g.members]), [[G1, 3]]);
  assert.equal(fs.existsSync(f.memberFile('0e0e0e0e-4444-4444-8444-444444444444')), true, 'a membership whose group is not there is not removed: the group may be on its way from another window');
  f.gone.add(S3);
  const snap2 = f.store.snapshotGroups(new Set([S1]), new Map([[S2, 'x.jsonl']]));
  assert.equal(fs.existsSync(f.memberFile(S3)), false, 'not running and no transcript: removed');
  assert.deepEqual(snap2.groups.map((g) => [g.id, g.members]), [[G1, 2]]);
});

test('snapshotGroups gives the sorted groups with their member counts and the effective group of a session', () => {
  const f = fixture();
  f.store.setGroups({ op: 'create', id: G2, name: 'Later', order: 1 });
  f.store.setGroups({ op: 'create', id: G1, name: 'First', order: 0, assign: S1 });
  f.store.setGroups({ op: 'fold', id: G2, folded: true });
  const snap = f.store.snapshotGroups(new Set([S1]), new Map());
  assert.deepEqual(snap.groups, [
    { id: G1, name: 'First', order: 0, folded: false, members: 1 },
    { id: G2, name: 'Later', order: 1, folded: true, members: 0 },
  ]);
  assert.equal(snap.groupOf(S1), G1);
  assert.equal(snap.groupOf(S1.toUpperCase()), G1, 'ids are looked up in lower case');
  assert.equal(snap.groupOf(S2), null);
});

test('a group file that does not parse is no group at write time either, as in the snapshot: its member may lock in its window section, and nothing moves into it', () => {
  const f = fixture();
  f.store.setGroups({ op: 'create', id: G1, name: 'One', order: 0, assign: S1 });
  fs.writeFileSync(f.groupFile(G1), '{ not json');
  assert.equal(f.store.snapshotGroups(new Set([S1]), new Map()).groupOf(S1), null, 'the board shows it ungrouped');
  assert.equal(f.store.effectiveGroupNow(S1), null, 'and a lock within its window section is allowed');
  assert.throws(() => f.store.setGroups({ op: 'move', sessionId: S2, group: G1 }), (e) => e.code === 'invalid' && /does not parse/.test(e.message));
  assert.equal(fs.existsSync(f.memberFile(S2)), false, 'nothing written');
  assert.equal(fs.existsSync(f.groupFile(G1)), true, 'the file is left as it is');
});

test('effectiveGroupNow reads at write time; a group file that cannot be read is a retryable refusal', () => {
  let fail = false;
  const fsx = Object.assign({}, fs, {
    readFileSync: (p, ...rest) => {
      if (fail && String(p).includes(path.sep + 'groups' + path.sep)) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
      return fs.readFileSync(p, ...rest);
    },
  });
  const f = fixture({ fs: fsx });
  f.store.setGroups({ op: 'create', id: G1, name: 'One', order: 0, assign: S1 });
  assert.equal(f.store.effectiveGroupNow(S1), G1);
  assert.equal(f.store.effectiveGroupNow(S2), null);
  fs.unlinkSync(f.groupFile(G1));
  assert.equal(f.store.effectiveGroupNow(S1), null, 'a group that is not there: none');
  f.store.setGroups({ op: 'create', id: G2, name: 'Two', order: 0, assign: S2 });
  fail = true;
  assert.throws(() => f.store.effectiveGroupNow(S2), (e) => e.code === 'retry');
  assert.throws(() => f.store.setGroups({ op: 'move', sessionId: S1, group: G2 }), (e) => e.code === 'retry', 'a move cannot tell whether the group is there: refused, to be tried again');
  assert.equal(fs.existsSync(f.memberFile(S1)), true, 'and nothing was changed');
});

test('two windows on one folder: a create with assign in one while the other reconciles loses nothing', () => {
  const a = fixture();
  const b = fixture({ dataDir: a.dataDir });
  b.gone.add(S1);   // window B does not see S1's transcript (it is not in its index and not on its disk yet)
  // B reads the groups folder before A creates the group ...
  const before = b.store.readGroups();
  assert.equal(before.groups.size, 0);
  // ... A creates the group and assigns S1 ...
  a.store.setGroups({ op: 'create', id: G1, name: 'Shared', order: 0, assign: S1 });
  // ... and B's reconcile runs with S1 running in A's window
  const snapB = b.store.snapshotGroups(new Set([S1]), new Map());
  assert.equal(fs.existsSync(a.memberFile(S1)), true);
  assert.equal(snapB.groupOf(S1), G1);
  assert.deepEqual(snapB.groups.map((g) => [g.id, g.members]), [[G1, 1]]);
  // a member file whose group B could not see yet is not removed by B either
  fs.writeFileSync(a.memberFile(S2), JSON.stringify({ group: G2, at: 3 }));
  b.store.snapshotGroups(new Set([S2]), new Map());
  a.store.setGroups({ op: 'create', id: G2, name: 'Late', order: 1 });
  assert.equal(b.store.snapshotGroups(new Set([S2]), new Map()).groupOf(S2), G2);
});
