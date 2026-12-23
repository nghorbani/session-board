'use strict';
/*
 * Recycle context, the board side: turns the hook on and off, says what a row may ask for, writes
 * the request and ends one nobody will answer. The records and their rules are recycle-hook.cjs's.
 *
 *   turnOn  ──▶ hook.cjs copied to DATA_DIR/recycle ──▶ six entries in ~/.claude/settings.json
 *   request ──▶ requests/<session>.json ──▶ the hook takes it from there
 *   sweep   ──▶ at every poll: a request past its time fails, a folder left on our limit is cleaned
 *
 * The hook runs from the data folder, not from the extension's own, whose name changes with every
 * version. Windows may run different versions side by side, so a board never replaces a newer hook.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const hookApi = require('./recycle-hook.cjs');

const MIN_TOKENS = 120000;                    // the low limit compacts from about 67k on; below this a recycle gains little
const FAILED_SHOWN_MS = 30 * 60 * 1000;
const HOOK_SOURCE = path.join(__dirname, 'recycle-hook.cjs');
const LATER = 'it was open before this was turned on or updated: click while it works, or from its next start, resume, compact or folder change on';

const OUTDATED = 'the last update of its hook did not get into settings.json: click while it works, or run "Session Board: Turn On Recycle Context"';

/** The events the hook needs, with what each entry carries beside the command. `timeout` is in seconds. */
const EVENTS = {
  SessionStart: { hook: { timeout: 30 } },
  CwdChanged: { hook: { timeout: 30 } },                                     // a folder change drops the watch: this one sets it again
  FileChanged: { hook: { timeout: 30, asyncRewake: true } },                 // asyncRewake: exit 2 wakes an idle session
  Stop: { hook: { timeout: 120 } },                                          // it may wait a minute for another session of the folder
  ConfigChange: { matcher: 'local_settings', hook: { timeout: 30 } },
  PreCompact: { matcher: 'auto', hook: { timeout: 30 } },
};

/** Without one of these it counts as off: other sessions of a folder would not be safe. CwdChanged came later, and refreshHook adds it. */
const NEEDED = Object.keys(EVENTS).filter((ev) => ev !== 'CwdChanged');

const versionOf = (text) => Number((/const HOOK_VERSION = (\d+);/.exec(text || '') || [])[1] || 0);

function nodeOnPath() {
  const r = spawnSync('node', ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
  return r.status === 0 ? String(r.stdout).trim() : null;
}

function createRecycle(deps) {
  const root = path.join(deps.dataDir, 'recycle');
  const hookFile = path.join(root, 'hook.cjs');
  const hookPath = hookFile.replace(/\\/g, '/');
  const settingsFile = path.join(deps.claudeDir, 'settings.json');
  const store = hookApi.createStore(root, { patience: 0 });                 // the extension host must not wait; the next poll tries again
  const nodeVersion = deps.nodeVersion || nodeOnPath;
  let cached = { key: null, on: false, complete: false };

  // -- on and off --------------------------------------------------------------------------

  const parse = (text) => JSON.parse(text.replace(/^\uFEFF/, ''));          // some editors put a byte order mark in front
  const isOurs = (h) => Boolean(h) && Array.isArray(h.args) && h.args.includes(hookPath);
  const groupsOf = (settings, ev) => (settings.hooks && Array.isArray(settings.hooks[ev]) ? settings.hooks[ev] : []);
  const hasOurs = (settings, ev) => groupsOf(settings, ev).some((g) => g && Array.isArray(g.hooks) && g.hooks.some(isOurs));
  const hasAll = (settings, events) => events.every((ev) => hasOurs(settings, ev));

  /** What settings.json holds of ours: { on, complete }, read again when the file changed. */
  function registered() {
    let key = null;
    try { const st = fs.statSync(settingsFile); key = st.mtimeMs + ':' + st.size; } catch (_) { /* no file: off */ }
    if (key !== cached.key || key === null) {
      let s = null;
      try { s = parse(fs.readFileSync(settingsFile, 'utf8')); } catch (e) {
        if (e && e.code && e.code !== 'ENOENT') return cached;                // refused for now: the last answer holds, and the next call reads again
      }                                                                       // missing, or does not parse: off
      cached = { key, on: Boolean(s) && hasAll(s, NEEDED), complete: Boolean(s) && hasAll(s, Object.keys(EVENTS)) };
    }
    return cached;
  }
  const state = () => (deps.supported ? { on: registered().on } : null);

  /** Take our entries out, and only what becomes empty by that. */
  function without(settings) {
    for (const ev of Object.keys(settings.hooks || {})) {
      if (!hasOurs(settings, ev)) continue;
      const groups = [];
      for (const g of settings.hooks[ev]) {
        if (!g || !Array.isArray(g.hooks) || !g.hooks.some(isOurs)) { groups.push(g); continue; }
        const rest = g.hooks.filter((h) => !isOurs(h));
        if (rest.length) groups.push(Object.assign({}, g, { hooks: rest }));
      }
      if (groups.length) settings.hooks[ev] = groups; else delete settings.hooks[ev];
    }
    if (settings.hooks && !Object.keys(settings.hooks).length) delete settings.hooks;
    return settings;
  }

  /**
   * Change settings.json: a copy beside it first, the same formatting, and no write over a change made meanwhile.
   * `change` gives null to leave the file as it is; `first` runs only when there is something to write. True when it wrote.
   */
  function editSettings(change, first) {
    let file = settingsFile;
    try { file = fs.realpathSync(settingsFile); } catch (_) { /* not there yet */ }   // a linked file stays a link
    for (let i = 0; i < 5; i++) {
      const before = store.readText(file);
      let settings = {};
      if (before !== null) {
        try { settings = parse(before); } catch (_) { settings = null; }
        if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error(settingsFile + ' does not parse, so it was left as it is');
      }
      const had = JSON.stringify(settings);
      const next = change(settings);
      if (!next || JSON.stringify(next) === had) return false;               // the content counts, not how the user laid it out
      const text = hookApi.formatLike(before, next);
      if (first) first();
      if (before !== null) fs.writeFileSync(settingsFile + '.bak-session-board', before);
      if (store.writeText(file, text, () => store.readText(file) === before)) return true;
    }
    throw new Error(settingsFile + ' keeps changing; try again');
  }

  function installHook() {
    const own = fs.readFileSync(HOOK_SOURCE, 'utf8');
    const there = store.readText(hookFile);
    if (there !== own && versionOf(there) <= versionOf(own)) store.writeText(hookFile, own);
  }
  /** After an update of the board: the hook that is registered follows, and an event it did not have yet is added. */
  function refreshHook() {
    if (!deps.supported || !registered().on) return;
    installHook();
    if (!registered().complete) register(true);
  }

  function turnOn() {
    if (!deps.supported) throw new Error('Recycle context works on Windows only');
    if (!nodeVersion()) throw new Error('Recycle context needs Node.js: `node` was not found on the PATH');
    installHook();
    register();
  }

  /**
   * Our entries into settings.json; `update`: only while they still count as on, as another window may turn them off
   * meanwhile. A mark from before says nothing, as that session's watch may have gone with an event that was missing: the
   * marks go first, so a removal that fails leaves the entries incomplete for the next try, and once more after the write,
   * for a session that started or changed its folder in between.
   */
  function register(update) {
    const wrote = editSettings((settings) => {
      if (update && !hasAll(settings, NEEDED)) return null;
      without(settings);
      settings.hooks = settings.hooks || {};
      for (const [ev, e] of Object.entries(EVENTS)) {
        const group = Object.assign(e.matcher ? { matcher: e.matcher } : {}, { hooks: [Object.assign({ type: 'command', command: 'node', args: [hookPath] }, e.hook)] });   // args: started without a shell, whatever the path holds
        settings.hooks[ev] = (Array.isArray(settings.hooks[ev]) ? settings.hooks[ev] : []).concat([group]);
      }
      return settings;
    }, forgetListening);
    if (wrote) forgetListening();
  }
  const forgetListening = () => fs.rmSync(path.join(root, 'listening'), { recursive: true, force: true });

  function turnOff() {
    if (requests().some((r) => hookApi.ACTIVE.has(r.req.phase))) return { ok: false, message: 'a session is being recycled right now; try again in a minute' };
    editSettings(without);
    forgetListening();                                      // a watch may go with its hook: a session listens again after its next start, resume, compact or folder change
    return { ok: true };
  }

  // -- requests ------------------------------------------------------------------------------

  function requests() {
    let names = [];
    try { names = fs.readdirSync(path.join(root, 'requests')); } catch (_) { return []; }
    return names.filter((n) => n.endsWith('.json')).map((n) => ({ id: n.slice(0, -5), req: store.readRequest(n.slice(0, -5)) })).filter((r) => r.req);
  }

  /** Whether the running process of a row watches for requests: its start or a folder change left the mark, not an earlier run. */
  function listens(row) {
    const since = store.listeningSince(row.sessionId);
    return since !== null && since >= Number(row.startedAt || 0) - 1000;
  }

  /** Why this row cannot be recycled now, in words for its button and menu; null when it can. */
  function blockedFor(row, on) {
    if (!(Number(row.pid) > 0)) return 'the session does not run';
    if (!row.window) return 'only for sessions in a VS Code window';
    if (!(Number(row.contextTokens) >= MIN_TOKENS)) return 'its context is under 120k tokens';
    if (row.status === 'waiting') return 'it waits for your answer first';
    if (on && row.status !== 'busy' && !registered().complete) return OUTDATED;   // a folder change would drop the watch, whatever the mark says
    if (on && row.status !== 'busy' && !listens(row)) return LATER;
    return null;
  }

  function rowState(row, now) {
    const st = state();
    if (!st) return null;
    const req = store.readRequest(row.sessionId);
    const mine = req && Number(req.pid) === Number(row.pid);
    const age = req ? (now || Date.now()) - req.failedAt : Infinity;
    const shown = mine && (hookApi.ACTIVE.has(req.phase) || (req.phase === 'failed' && age < FAILED_SHOWN_MS));
    // a checkpoint that a compact by hand still brings back: every window says so, not only the one that asked
    const byHand = shown && req.phase === 'failed' && req.manual && age < hookApi.MANUAL_MS
      ? '; its checkpoint is saved: run /compact in the session within ' + Math.ceil((hookApi.MANUAL_MS - age) / 60000) + ' min and it comes back' : '';
    return { blocked: blockedFor(row, st.on), phase: shown ? req.phase : null, reason: shown && req.phase === 'failed' ? (req.reason || 'unknown') + byHand : null };
  }

  function request(row) {
    const st = state();
    if (!st || !st.on) return { ok: false, code: 'off', message: 'Recycle context is turned off' };
    const why = row ? blockedFor(row, true) : 'the session does not run';
    if (why) return { ok: false, code: why === LATER ? 'later' : 'blocked', message: why };
    const r = store.createRequest(row.sessionId, { pid: row.pid });
    return r.ok ? r : { ok: false, code: r.code, message: 'it is being recycled already' };
  }

  /** `rows` are the running sessions as the poll read them, null when it could not. */
  function sweep(rows, now) {
    if (!deps.supported) return;
    const status = new Map((rows || []).map((r) => [r.sessionId, r.status]));
    for (const { id, req } of requests()) {
      const alive = hookApi.pidAlive(req.pid);
      const reason = hookApi.expired(req, { now, alive, status: rows ? status.get(id) : 'unknown' });
      if (!reason) continue;
      try { store.setPhase(id, req, 'failed', { reason, manual: alive && req.phase === 'compacting' }, true); } catch (_) { /* the next poll tries again */ }   // true: not over a phase the hook wrote since the read
    }
    store.sweepLocks(now);
  }

  /** requestOf gives null also for a file a poll could not read; only a missing file means the request is gone. */
  const requestGone = (sessionId) => !fs.existsSync(store.requestFile(sessionId));

  return { state, turnOn, turnOff, refreshHook, rowState, request, requestOf: store.readRequest, requestGone, sweep };
}

module.exports = { createRecycle, MIN_TOKENS };
