'use strict';
/*
 * Groups store: the board's own groups of sessions, across windows. Pure module, no vscode
 * import: fs, the data folder, the atomic writer and the lock store are injected, the way
 * notes.cjs takes its dependencies, so tests run on a temp folder.
 *
 * Layout, one file per item so two windows never need a lock between them:
 *   <dataDir>/groups/<groupId>.json    = { id, name, order, folded, at }
 *   <dataDir>/members/<sessionId>.json = { group, at }
 * Both written to a temp file and renamed (writeJsonAtomic). Last write wins between windows.
 *
 * This module is the only writer of groups/ and members/. It never writes a lock file: a move
 * that carries a lock, or clears one, goes through the setLocks it is given.
 *
 * Effective group, one rule for the snapshot and for every write check: a session's group is
 * the one its member file names when that group file exists and was read; otherwise none. A
 * group that is not there is never a reason to remove a member file (another window may be
 * creating it this moment), and a failed read keeps the last good result and deletes nothing.
 */

const nodeFs = require('fs');
const path = require('path');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NAME_MAX = 60;           // characters, not UTF-16 units
const GROUP_MAX = 50;
const ORDER_MAX = 99999;
const SLOT_MAX = 9999;         // core.cjs LOCK_MAX_SLOT
const BAD_CHARS = /[\p{Cc}\p{Cf}]/u;   // control and format characters, bidi overrides included

/** What setGroups refuses: an Error with code 'invalid', which the browser server answers with a 400. */
function invalid(message) { return Object.assign(new Error(message), { code: 'invalid' }); }
/** A check that could not be made right now (a folder that does not answer): try again, nothing was written. */
function retry(message) { return Object.assign(new Error(message), { code: 'retry' }); }

function isObject(v) { return v != null && typeof v === 'object' && !Array.isArray(v); }

function checkGroupId(id) {
  if (typeof id !== 'string' || !UUID_RE.test(id)) throw invalid('not a group id');
  return id.toLowerCase();
}
function checkSessionId(id) {
  if (typeof id !== 'string' || !UUID_RE.test(id)) throw invalid('not a session id');
  return id.toLowerCase();   // Claude Code's ids are lower case, as setLocks stores them
}
function checkName(name) {
  if (typeof name !== 'string') throw invalid('a group name must be text');
  const clean = name.trim();
  if (!clean) throw invalid('a group name cannot be empty');
  if ([...clean].length > NAME_MAX) throw invalid('a group name has at most 60 characters');
  if (BAD_CHARS.test(clean)) throw invalid('a group name cannot hold control or format characters');
  return clean;
}
function checkOrder(order) {
  if (typeof order !== 'number' || !Number.isInteger(order) || order < 0 || order > ORDER_MAX) throw invalid('not an order: ' + (typeof order === 'number' ? order : typeof order));
  return order;
}
/** The lock of a move: { slot, move? } in the target container; the ids in `move` are checked by the lock store. */
function checkLock(lock) {
  if (lock == null) return null;
  if (!isObject(lock)) throw invalid('a lock must be an object with slot and move');
  const slot = lock.slot;
  if (typeof slot !== 'number' || !Number.isInteger(slot) || slot < 0 || slot > SLOT_MAX) throw invalid('not a slot: ' + (typeof slot === 'number' ? slot : typeof slot));
  if (lock.move != null && !isObject(lock.move)) throw invalid('a lock move must be an object of session id to slot');
  return { slot, move: lock.move == null ? null : lock.move };
}

/** Groups in the order the page draws them: by order, then name, then id. */
function groupList(groups) {
  return [...groups.values()].sort((a, b) => (a.order - b.order) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function createGroupsStore(deps) {
  deps = deps || {};
  const fs = deps.fs || nodeFs;
  if (!deps.dataDir) throw new Error('groups store needs a data folder');
  const groupsDir = path.join(deps.dataDir, 'groups');
  const membersDir = path.join(deps.dataDir, 'members');
  const writeJsonAtomic = deps.writeJsonAtomic;
  const setLocks = deps.setLocks;
  const checkLocks = deps.checkLocks || (() => {});
  const transcriptGone = deps.transcriptGone || (() => false);
  const now = deps.now || Date.now;
  const log = deps.log || (() => {});

  let lastGroups = new Map();
  let lastMembers = new Map();
  const loggedBad = new Set();   // group files already reported as unreadable, so a poll does not log them every 4 s

  const groupFile = (id) => path.join(groupsDir, id + '.json');
  const memberFile = (id) => path.join(membersDir, id + '.json');

  /** The UUID-named .json files of one folder; a folder not made yet is empty, any other failure is null. */
  function listIds(dir) {
    let names;
    try { names = fs.readdirSync(dir); } catch (e) { return e && e.code === 'ENOENT' ? [] : null; }
    const ids = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;   // temp files of a write on its way, strays
      const id = name.slice(0, -5);
      if (UUID_RE.test(id)) ids.push(id.toLowerCase());
    }
    return ids;
  }

  /** One record, or { failed } when the file is there but cannot be read now, or null when it is not there. */
  function readRecord(file) {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch (e) { return e && e.code === 'ENOENT' ? null : { failed: true }; }
    try { return { rec: JSON.parse(text) }; } catch (_) { return { rec: undefined }; }
  }

  function groupFrom(id, rec) {
    if (!isObject(rec) || typeof rec.name !== 'string' || !rec.name.trim()) return null;
    return {
      id,
      name: rec.name,
      order: Number.isInteger(rec.order) ? rec.order : 0,
      folded: rec.folded === true,
      at: Number(rec.at) || 0,
    };
  }

  /** All groups as a Map; a failed folder read answers the last good result with ok false. */
  function readGroups() {
    const ids = listIds(groupsDir);
    if (!ids) return { ok: false, groups: lastGroups };
    const out = new Map();
    for (const id of ids) {
      const r = readRecord(groupFile(id));
      if (!r) continue;   // removed between the listing and the read
      if (r.failed) { if (lastGroups.has(id)) out.set(id, lastGroups.get(id)); continue; }   // held by another process right now
      const g = groupFrom(id, r.rec);
      if (!g) {
        if (!loggedBad.has(id)) { loggedBad.add(id); log('group file ' + id + '.json does not parse; skipped, left in place'); }
        continue;
      }
      loggedBad.delete(id);
      out.set(id, g);
    }
    lastGroups = out;
    return { ok: true, groups: out };
  }

  /** All memberships as a Map of session id to { group, at }; a failed folder read answers the last good result with ok false. */
  function readMembers() {
    const ids = listIds(membersDir);
    if (!ids) return { ok: false, members: lastMembers };
    const out = new Map();
    for (const id of ids) {
      const r = readRecord(memberFile(id));
      if (!r) continue;
      if (r.failed) { if (lastMembers.has(id)) out.set(id, lastMembers.get(id)); continue; }
      const rec = r.rec;
      if (!isObject(rec) || typeof rec.group !== 'string' || !UUID_RE.test(rec.group)) continue;   // skipped, not deleted
      out.set(id, { group: rec.group.toLowerCase(), at: Number(rec.at) || 0 });
    }
    lastMembers = out;
    return { ok: true, members: out };
  }

  /**
   * Remove the memberships whose session is gone: not running, not in the transcript index and
   * no transcript on disk (an archived session keeps its transcript in the board's archive, so it
   * keeps its group). Never because a group is missing. A member file that cannot be removed
   * stays for the next snapshot.
   */
  function reconcileMembers(members, liveIds, index) {
    for (const id of [...members.keys()]) {
      if (liveIds.has(id) || (index && index.has(id)) || !transcriptGone(id)) continue;
      try { fs.unlinkSync(memberFile(id)); } catch (e) { if (!e || e.code !== 'ENOENT') continue; }
      members.delete(id);
    }
  }

  /**
   * What a snapshot needs: the groups in their order with `members` (member files naming each,
   * after reconcile; closed windows and archived sessions counted) and the effective group of a
   * session. Reconcile runs only on a members read that succeeded.
   */
  function snapshotGroups(liveIds, index) {
    const g = readGroups();
    const m = readMembers();
    if (m.ok) reconcileMembers(m.members, liveIds || new Set(), index || new Map());
    const counts = new Map();
    for (const rec of m.members.values()) if (g.groups.has(rec.group)) counts.set(rec.group, (counts.get(rec.group) || 0) + 1);
    const groups = groupList(g.groups).map((x) => ({ id: x.id, name: x.name, order: x.order, folded: x.folded, members: counts.get(x.id) || 0 }));
    const groupOf = (sessionId) => {
      const rec = m.members.get(String(sessionId || '').toLowerCase());
      return rec && g.groups.has(rec.group) ? rec.group : null;
    };
    return { groups, groupOf, groupsOk: g.ok, membersOk: m.ok };
  }

  /** Whether a group file is there right now; a look that fails is a retryable refusal, never a guess. */
  function groupExists(id) {
    try { fs.statSync(groupFile(id)); return true; } catch (e) {
      if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return false;
      throw retry('the groups folder cannot be read right now; try again');
    }
  }

  /** The effective group of one session at write time (for setLocks' `within` check and for moves). */
  function effectiveGroupNow(sessionId) {
    const id = checkSessionId(sessionId);
    const r = readRecord(memberFile(id));
    if (!r) return null;
    if (r.failed) throw retry('the membership of this session cannot be read right now; try again');
    const rec = r.rec;
    if (!isObject(rec) || typeof rec.group !== 'string' || !UUID_RE.test(rec.group)) return null;
    const group = rec.group.toLowerCase();
    return groupExists(group) ? group : null;
  }

  function readGroupForWrite(id) {
    const r = readRecord(groupFile(id));
    if (!r) throw invalid('no such group (deleted in another window?)');
    if (r.failed) throw retry('this group cannot be read right now; try again');
    const g = groupFrom(id, r.rec);
    if (!g) throw invalid('this group\'s file does not parse; it is left as it is');
    return g;
  }

  function writeGroup(g) { writeJsonAtomic(fs, groupFile(g.id), { id: g.id, name: g.name, order: g.order, folded: g.folded, at: now() }); }

  /** A step after the first write failed: say what was written and what was not; the page takes the next snapshot as the truth. */
  function partial(e, written) {
    const message = written + ': ' + String((e && e.message) || e);
    return Object.assign(new Error(message), { code: e && e.code === 'invalid' ? 'invalid' : (e && e.code) || 'failed', partial: true });
  }

  /** The lock part of a move, after the member file: set within the target container, or clear the old lock. */
  function lockAfterMove(sessionId, group, lock) {
    if (lock) setLocks({ set: { [sessionId]: lock.slot }, ...(lock.move ? { move: lock.move } : {}), within: group });
    else setLocks({ clear: [sessionId] });
  }

  function create(req) {
    const id = checkGroupId(req.id);
    const name = checkName(req.name);
    const order = checkOrder(req.order);
    const assign = req.assign == null ? null : checkSessionId(req.assign);
    const ids = listIds(groupsDir);
    if (!ids) throw retry('the groups folder cannot be read right now; try again');
    if (ids.includes(id)) throw invalid('a group with this id exists');
    if (ids.length >= GROUP_MAX) throw invalid('at most 50 groups');
    writeGroup({ id, name, order, folded: false });
    if (!assign) return { op: 'create', created: 1, assigned: 0 };
    try { writeJsonAtomic(fs, memberFile(assign), { group: id, at: now() }); }
    catch (e) { throw partial(e, 'the group was made, but the session was not put in it'); }
    try { lockAfterMove(assign, id, null); }
    catch (e) { throw partial(e, 'the group was made and the session put in it, but its old lock was not cleared'); }
    return { op: 'create', created: 1, assigned: 1 };
  }

  function rename(req) {
    const id = checkGroupId(req.id);
    const name = checkName(req.name);
    const g = readGroupForWrite(id);
    writeGroup(Object.assign(g, { name }));
    return { op: 'rename', changed: 1 };
  }

  function fold(req) {
    const id = checkGroupId(req.id);
    if (typeof req.folded !== 'boolean') throw invalid('folded must be true or false');
    const g = readGroupForWrite(id);
    writeGroup(Object.assign(g, { folded: req.folded }));
    return { op: 'fold', changed: 1 };
  }

  function reorder(req) {
    if (!isObject(req.orders)) throw invalid('orders must be an object of group id to order');
    const entries = Object.keys(req.orders).map((id) => [checkGroupId(id), checkOrder(req.orders[id])]);
    if (!entries.length) throw invalid('orders is empty');
    if (entries.length > GROUP_MAX) throw invalid('at most 50 groups');
    if (new Set(entries.map((e) => e[0])).size !== entries.length) throw invalid('a group id is named twice');
    let changed = 0;
    for (const [id, order] of entries) {
      let g;
      try { g = readGroupForWrite(id); } catch (e) { if (e.code === 'invalid') continue; throw changed ? partial(e, changed + ' group(s) were moved before this one failed') : e; }
      try { writeGroup(Object.assign(g, { order })); } catch (e) { throw changed ? partial(e, changed + ' group(s) were moved before this one failed') : e; }
      changed += 1;
    }
    return { op: 'order', changed };
  }

  /** Removes the group file and nothing else: member files and locks that name it are left; readers treat it as none. */
  function remove(req) {
    const id = checkGroupId(req.id);
    try { fs.unlinkSync(groupFile(id)); } catch (e) {
      if (e && e.code === 'ENOENT') return { op: 'delete', deleted: 0 };
      throw e;
    }
    return { op: 'delete', deleted: 1 };
  }

  function move(req) {
    const sessionId = checkSessionId(req.sessionId);
    const group = req.group == null ? null : checkGroupId(req.group);
    const lock = checkLock(req.lock);
    if (lock) checkLocks({ set: { [sessionId]: lock.slot }, ...(lock.move ? { move: lock.move } : {}), within: group });
    if (group && !groupExists(group)) throw invalid('no such group (deleted in another window?)');
    if (group) writeJsonAtomic(fs, memberFile(sessionId), { group, at: now() });
    else {
      try { fs.unlinkSync(memberFile(sessionId)); } catch (e) { if (!e || e.code !== 'ENOENT') throw e; }
    }
    try { lockAfterMove(sessionId, group, lock); }
    catch (e) {
      const what = group
        ? (lock ? 'moved to the group, but the lock was not written' : 'moved to the group, but the old lock was not cleared')
        : (lock ? 'taken out of its group, but the lock was not written' : 'taken out of its group, but the old lock was not cleared');
      throw partial(e, what);
    }
    return { op: 'move', group, locked: Boolean(lock) };
  }

  const OPS = { create, rename, fold, order: reorder, delete: remove, move };

  /** One operation per request, each with a fixed shape checked before anything is written. */
  function setGroups(req) {
    if (!isObject(req)) throw invalid('groups must be an object with an op');
    const op = Object.prototype.hasOwnProperty.call(OPS, req.op) ? OPS[req.op] : null;
    if (!op) throw invalid('unknown op');
    return op(req);
  }

  return { setGroups, readGroups, readMembers, reconcileMembers, snapshotGroups, effectiveGroupNow, groupsDir, membersDir };
}

module.exports = { createGroupsStore, groupList, GROUP_MAX, NAME_MAX };
