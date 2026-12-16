'use strict';
/*
 * Recycle context, the hook side. Claude Code runs this file as a hook (the board copies it to
 * DATA_DIR/recycle/hook.cjs and registers it for five events); the board requires it for the
 * records both sides read. It is the one owner of their format:
 *
 *   requests/<session>.json      { id, phase, pid, at, times, reason, checkpoint, normal, manual, failedAt }
 *   requests/<session>.<id>.taken   left by the one hook run that took the request
 *   listening/<session>.json     { at }: this session's start named its request file to watch
 *   locks/<hash>.json            the settings file of one project folder, while a limit of ours is in it
 *   seen/<session>               the last limit the session's own ConfigChange hook saw
 *   checkpoints/<session>/*.md
 *
 *   click ──▶ requested ──FileChanged (or the end of the turn)──▶ saving: the session is told to pause
 *     and to end its turn with a checkpoint ──Stop──▶ file written, folder locked, limit low: compacting
 *     ──next request──▶ Claude Code compacts; PreCompact puts the limit back before it runs
 *     ──SessionStart(compact)──▶ key and lock gone, checkpoint into the fresh context: done
 *   no checkpoint, no reload, no compact, process gone ──▶ failed, with the reason
 *
 * Nothing can send /compact to a running session from outside, and autoCompactWindow is read only
 * when a session starts. CLAUDE_CODE_AUTO_COMPACT_WINDOW in the `env` of the project folder's
 * .claude/settings.local.json is taken over by running sessions within about a second. Taking the
 * variable out does not undo it; `auto` or an empty value does. Every session of the folder would
 * take it over, so ConfigChange blocks the reload in all but the target, and PreCompact blocks an
 * automatic compact in a session that caught the low limit all the same. Both decide from the file,
 * the lock and the session's own variable, and block when they cannot read. Everything else fails
 * open: an error ends with exit 0 and one line in hook.log.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const HOOK_VERSION = 1;                        // a board only replaces an installed hook of the same or a lower version
const VAR = 'CLAUDE_CODE_AUTO_COMPACT_WINDOW';
const LOW = '100001';                          // Claude Code takes 100000 and up; the odd number is ours, so a limit the user set is never taken for it
const UNDO = 'auto';
const UNDO_AGAIN = '';                         // means the same; writing the same value twice would be no change to reload
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACTIVE = new Set(['requested', 'saving', 'compacting']);

const PICKUP_MS = 60 * 1000;                   // an idle session that listens takes a request within a second or two
const SAVING_MS = 60 * 60 * 1000;              // the pause waits for the command that runs
const WAKE_MS = 20 * 1000;                     // a session told to save is busy within a few seconds
const COMPACTING_MS = 5 * 60 * 1000;
const LOCK_STALE_MS = 3 * 60 * 1000;
const LOCK_WAIT_MS = 60 * 1000;                // for another session of the folder, which needs about 15 s
const RELOAD_MS = 10 * 1000;
const SETTLE_MS = 3 * 1000;                    // between the undo and taking the key out, so every session has loaded the undo
const MANUAL_MS = 10 * 60 * 1000;
const STUCK_TOKENS = 300000;
const INLINE_MAX = 9000;                       // Claude Code cuts a hook text at 10,000 characters
const FACTS_MIN = 400;                         // what the board adds to a checkpoint gives way to it, down to this
const CHECKPOINTS_KEPT = 5;
const PRUNE_MS = 30 * 24 * 60 * 60 * 1000;
const LOG_MAX = 256 * 1024;

const BEGIN = '===== CHECKPOINT =====';
const END = '===== END OF CHECKPOINT =====';

const SAVE_TEXT = `[Session Board] The user pressed "Recycle context": your context is about to be compacted, and you go on right afterwards from a checkpoint you write now.

Pause now. Start no further step of the task you are on, even if steps are left. Only if files are half edited, bring them to a consistent state first.

Then end your turn with the checkpoint as your whole message. Use no tool for it, the board saves it. Write for someone who knows nothing of this conversation: exact paths, commands, ids and numbers, under 7,000 characters. Keep the two marker lines exactly as they are:

${BEGIN}
## Goal
What the user wants, in their words where it matters, with every rule and limit they gave.
## Decisions
What was decided and why, and what was ruled out.
## State
What is done; what is checked and what is not. Files touched. Anything outside the files: branches, processes, things sent or published.
## Where I stopped
The exact step, and whether it is finished.
## Steps left
Numbered, in order, the next one first.
## Notes
What did not work, open questions to the user, commands or agents still running in the background.
${END}`;

const sleep = (ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

/** Whether a process runs; a signal that is refused also means it does. */
function pidAlive(pid) {
  if (!(Number(pid) > 0)) return false;
  try { process.kill(Number(pid), 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

/** A settings object as text, with the indent, the line ends and the last line of the text it replaces (null: a new file). */
function formatLike(before, o) {
  const indent = before === null ? '  ' : (/^([ \t]+)"/m.exec(before) || [null, '  '])[1];
  let text = JSON.stringify(o, null, indent);
  if (before === null || /\n$/.test(before)) text += '\n';
  return before !== null && /\r\n/.test(before) ? text.replace(/\n/g, '\r\n') : text;
}

/** Why an active request is over without a result, or null while it may still get one. `status` is the session's as the board reads it. */
function expired(req, o) {
  if (!req || !ACTIVE.has(req.phase)) return null;
  if (!o.alive) return 'the session ended';
  const age = o.now - Number((req.times && req.times[req.phase]) || req.at || 0);
  if (req.phase === 'requested') return age > PICKUP_MS && o.status !== 'busy' && o.status !== 'waiting' ? 'the session did not take the request' : null;
  if (req.phase === 'saving') {                // no hook runs when the user stops a turn, so an idle session is the only sign of it
    if (age > WAKE_MS && o.status === 'idle') return 'it was interrupted while it saved';
    return age > SAVING_MS ? 'the session wrote no checkpoint within an hour' : null;
  }
  return age > COMPACTING_MS ? 'the session did not compact' : null;
}

/**
 * The records under `root`. `patience` is how often a write that Windows refuses is tried again,
 * 50 ms apart: the hook has the time, the board (0) must not block and comes back at its next poll.
 */
function createStore(root, opts) {
  const patience = opts && opts.patience != null ? opts.patience : 60;
  const dir = (name) => path.join(root, name);
  const requestFile = (id) => path.join(dir('requests'), id + '.json');
  const listeningFile = (id) => path.join(dir('listening'), id + '.json');
  const seenFile = (id) => path.join(dir('seen'), id);

  /** Windows refuses to replace, remove or read a file while another process has it open in its own way. */
  function retry(fn) {
    for (let i = 0; ; i++) {
      try { return fn(); } catch (e) {
        if (i >= patience || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e;
        sleep(50);
      }
    }
  }
  /** A file's text, or null when there is none; any other failure is thrown. */
  function readText(file) {
    try { return retry(() => fs.readFileSync(file, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  }
  function readJson(file) {
    try { const o = JSON.parse(readText(file)); return o && typeof o === 'object' ? o : null; } catch (_) { return null; }
  }
  /** To a temp name and then a rename, so no reader meets half a file. `check` runs last before the rename and can call it off. */
  function writeText(file, text, check) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex');
    try {
      fs.writeFileSync(tmp, text);
      if (check && !check()) { fs.unlinkSync(tmp); return false; }
      retry(() => fs.renameSync(tmp, file));
      return true;
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch (_) { /* never written */ }
      throw e;
    }
  }
  const writeJson = (file, o) => writeText(file, JSON.stringify(o));
  function unlink(file) { try { retry(() => fs.unlinkSync(file)); } catch (e) { if (e.code !== 'ENOENT') throw e; } }
  /** Create a file that must not exist yet; false when it does. */
  function createOnly(file, text) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try { fs.writeFileSync(file, text, { flag: 'wx' }); return true; } catch (e) { if (e.code === 'EEXIST') return false; throw e; }
  }

  // -- requests ----------------------------------------------------------------------------

  const readRequest = (id) => readJson(requestFile(id));

  /** A click. Two windows can click one session: a guard file lets one of them look and write at a time. */
  function createRequest(id, o) {
    const guard = path.join(dir('requests'), id + '.click');
    if (!createOnly(guard, '')) {
      let age = 0;
      try { age = Date.now() - fs.statSync(guard).mtimeMs; } catch (_) { /* just gone */ }
      if (age < 5000) return { ok: false, code: 'busy' };
    }
    try {
      const old = readRequest(id);
      if (old && ACTIVE.has(old.phase)) return { ok: false, code: 'busy' };
      const now = Date.now();
      const req = { id: crypto.randomBytes(8).toString('hex'), phase: 'requested', pid: Number(o.pid), at: now, times: { requested: now } };
      unlink(requestFile(id));                                  // a new file, so the watch reports it whatever it made of the old one
      writeJson(requestFile(id), req);
      return { ok: true, id: req.id };
    } finally { unlink(guard); }
  }
  /** One hook run per request: the file event comes more than once, and the end of a turn can come with it. */
  const takeRequest = (id, req) => createOnly(path.join(dir('requests'), id + '.' + req.id + '.taken'), '');

  function setPhase(id, req, phase, extra) {
    const now = Date.now();
    Object.assign(req, { phase, times: Object.assign({}, req.times, { [phase]: now }) }, extra);
    if (phase === 'failed') req.failedAt = now;
    writeJson(requestFile(id), req);
    log(id, 'phase ' + phase + (req.reason && phase === 'failed' ? ': ' + req.reason : ''));
    return req;
  }

  /** The folder has to be there before Claude Code starts to watch a file in it: in a missing one it sees nothing later either. */
  function markListening(id) {
    fs.mkdirSync(dir('requests'), { recursive: true });
    writeJson(listeningFile(id), { at: Date.now() });
  }
  function listeningSince(id) { const r = readJson(listeningFile(id)); return r && Number(r.at) > 0 ? Number(r.at) : null; }

  // -- the limit in a project folder's settings ----------------------------------------------

  /** One lock per settings file: from the low limit until the key is out again. */
  function lockFile(localFile) {
    return path.join(dir('locks'), crypto.createHash('sha1').update(path.resolve(localFile).toLowerCase()).digest('hex').slice(0, 16) + '.json');
  }
  const readLock = (localFile) => { const t = readText(lockFile(localFile)); return t === null ? null : JSON.parse(t); };

  function parseSettings(text) {
    let o = null;
    try { o = JSON.parse(text.replace(/^\uFEFF/, '')); } catch (_) { /* below */ }
    if (!o || typeof o !== 'object' || Array.isArray(o)) throw new Error('.claude/settings.local.json of the project does not parse');
    return o;
  }
  function limitIn(localFile) {
    const t = readText(localFile);
    if (t === null) return { existed: false, value: undefined };
    const o = parseSettings(t);
    return { existed: true, value: o.env ? o.env[VAR] : undefined };
  }

  /**
   * Write our key, or take it out (undefined), and leave the rest as it is: indent, line ends and
   * last line included. The file is compared once more right before it is replaced, so a permission
   * Claude Code saves at the same moment is not lost. `existed` false: a file we made goes again.
   */
  function setLimit(localFile, value, existed) {
    for (let i = 0; i < 10; i++) {
      const before = readText(localFile);
      const o = before === null ? {} : parseSettings(before);
      if (value === undefined) {
        if (!o.env || !(VAR in o.env)) return;
        delete o.env[VAR];
        if (!Object.keys(o.env).length) delete o.env;
        if (!Object.keys(o).length && !existed) { unlink(localFile); return; }
      } else o.env = Object.assign({}, o.env, { [VAR]: value });
      const text = formatLike(before, o);
      if (text === before) return;
      if (writeText(localFile, text, () => readText(localFile) === before)) return;
    }
    throw new Error('.claude/settings.local.json of the project keeps changing');
  }

  /** The folder's lock for this session, or null when another session holds it for longer than `waitMs`. */
  function takeLock(localFile, rec, waitMs) {
    const until = Date.now() + waitMs;
    for (;;) {
      const now = limitIn(localFile);
      // the low limit without a lock is left over; `auto` may be the user's own and goes back as it was
      const lock = Object.assign({ at: Date.now(), localFile, existed: now.existed, before: now.value === LOW ? undefined : now.value }, rec);
      if (createOnly(lockFile(localFile), JSON.stringify(lock))) return lock;
      sweepLock(lockFile(localFile), Date.now());
      if (Date.now() >= until) return null;
      sleep(250);
    }
  }

  /** The key out, then the lock: in this order nobody takes the folder while a value of ours is in it. Nothing when another session has it by now. */
  function releaseLock(lock) {
    const now = readLock(lock.localFile);
    if (!now || now.sessionId !== lock.sessionId || now.at !== lock.at) return;
    setLimit(lock.localFile, lock.before, lock.existed);
    unlink(lockFile(lock.localFile));
  }

  /**
   * A lock whose owner is gone, or that is older than any cycle: first the undo, for every session
   * that caught the low limit, and some seconds later the key and the lock. Returns 'undone',
   * 'released' or null. The board calls it at its poll, the hook at every session start.
   */
  function sweepLock(file, now) {
    const lock = readJson(file);
    if (!lock || !lock.localFile) {                              // cut off while it was written: it would keep every reload of the folder out
      try { if (now - fs.statSync(file).mtimeMs > LOCK_STALE_MS) unlink(file); } catch (_) { /* no lock */ }
      return null;
    }
    if (pidAlive(lock.pid) && now - lock.at < LOCK_STALE_MS) return null;
    if (!lock.undoneAt) {
      const cur = limitIn(lock.localFile).value;
      if (cur === LOW) setLimit(lock.localFile, lock.normal || UNDO, lock.existed);
      writeJson(file, Object.assign(lock, { undoneAt: now }));
      return 'undone';
    }
    if (now - lock.undoneAt < SETTLE_MS) return null;
    releaseLock(lock);
    return 'released';
  }
  function sweepLocks(now) {
    let names = [];
    try { names = fs.readdirSync(dir('locks')); } catch (_) { return; }
    for (const n of names) if (n.endsWith('.json')) { try { sweepLock(path.join(dir('locks'), n), now); } catch (_) { /* the next poll tries again */ } }
  }

  // -- log and leftovers ---------------------------------------------------------------------

  function log(id, text) {
    const file = path.join(root, 'hook.log');
    try {
      if (fs.existsSync(file) && fs.statSync(file).size > LOG_MAX) fs.renameSync(file, file + '.old');
      fs.appendFileSync(file, new Date().toISOString() + ' ' + String(id).slice(0, 8) + ' ' + text + '\n');
    } catch (_) { /* a log never stops a session */ }
  }

  /** Records and checkpoints nobody touched for a month. */
  function prune(now) {
    for (const name of ['requests', 'listening', 'seen', 'checkpoints']) {
      let names = [];
      try { names = fs.readdirSync(dir(name)); } catch (_) { continue; }
      for (const n of names) {
        const f = path.join(dir(name), n);
        try { if (now - fs.statSync(f).mtimeMs > PRUNE_MS) fs.rmSync(f, { recursive: true, force: true }); } catch (_) { /* in use: next time */ }
      }
    }
  }

  return { root, requestFile, seenFile, lockFile, readText, writeText, readRequest, createRequest, takeRequest, setPhase, markListening, listeningSince,
    readLock, limitIn, setLimit, takeLock, releaseLock, sweepLock, sweepLocks, unlink, log, prune };
}

// -- the checkpoint ----------------------------------------------------------------------------

/** The text between the markers of a message, or the reason why there is none. The last pair counts: a session may quote the request first. */
function cutCheckpoint(message) {
  const a = message.lastIndexOf(BEGIN);
  if (a === -1) return { reason: 'the session wrote no checkpoint' };
  const b = message.indexOf(END, a);
  if (b === -1) return { reason: 'the checkpoint was cut off' };
  const body = message.slice(a + BEGIN.length, b).trim();
  return body.length < 80 ? { reason: 'the checkpoint was empty' } : { body };
}

function git(cwd, args) {
  try { return require('child_process').execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 4000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trimEnd(); } catch (_) { return ''; }
}

/** What the board can tell for sure, under what the session wrote. */
function factsOf(input) {
  const lines = ['Folder: ' + input.cwd];
  const branch = git(input.cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (branch) {
    const changed = git(input.cwd, ['status', '--short']).split('\n').filter(Boolean);
    lines.push('Branch: ' + branch + ' at ' + git(input.cwd, ['rev-parse', '--short', 'HEAD']));
    lines.push('Uncommitted: ' + (changed.length ? changed.length + ' files\n' + changed.slice(0, 20).join('\n') : 'nothing'));
  }
  const tasks = Array.isArray(input.background_tasks) ? input.background_tasks : [];
  if (tasks.length) lines.push('Still running in the background: ' + tasks.slice(0, 10).map((t) => String((t && (t.description || t.command || t.id)) || t)).join('; '));
  return lines.join('\n');
}

function saveCheckpoint(root, id, body, input) {
  const dir = path.join(root, 'checkpoints', id);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-') + '.md');
  const head = body + '\n\n## Recorded by the board\n', facts = factsOf(input);
  const room = Math.max(FACTS_MIN, INLINE_MAX - head.length - 10);
  fs.writeFileSync(file, head + (facts.length > room ? facts.slice(0, room) + ' ...' : facts) + '\n');
  for (const old of fs.readdirSync(dir).filter((n) => n.endsWith('.md')).sort().slice(0, -CHECKPOINTS_KEPT)) {
    try { fs.unlinkSync(path.join(dir, old)); } catch (_) { /* next time */ }
  }
  return file;
}

/** What the fresh context is told: the checkpoint, or where it is when it is too long for a hook. */
function restoreText(file) {
  const text = fs.readFileSync(file, 'utf8');
  const fits = text.length <= INLINE_MAX;
  return '[Session Board] The user had this context compacted. '
    + (fits ? 'Below is the checkpoint' : 'Read the file ' + file + ' first. It is the checkpoint')
    + ' you wrote right before. Where the summary above differs from it, the checkpoint is right; it also goes before any other notice about restoring a checkpoint. '
    + 'Continue at the first step left, without asking whether to continue. If what is left is a question to the user, ask it again and wait.'
    + (fits ? '\n\n' + text : '');
}

/** The context size from the end of a transcript: the last answer's input and cache tokens. 0 when unknown. */
function contextTokens(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size, len = Math.min(size, 512 * 1024), buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString('utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].indexOf('"usage"') === -1) continue;
      let o;
      try { o = JSON.parse(lines[i]); } catch (_) { continue; }
      const u = o.type === 'assistant' && !o.isSidechain && o.message && o.message.usage;
      const n = u ? (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0) : 0;
      if (n > 0) return n;
    }
  } catch (_) { /* unknown */ } finally { if (fd !== undefined) fs.closeSync(fd); }
  return 0;
}

// -- the hook ------------------------------------------------------------------------------------

/** The project's settings file. A linked one is its target: the link stays, and projects that share a file share its lock. */
function settingsFileOf(project) {
  let dir = path.join(project, '.claude');
  try { dir = fs.realpathSync(dir); } catch (_) { try { dir = path.join(fs.realpathSync(project), '.claude'); } catch (_2) { /* as given */ } }
  const file = path.join(dir, 'settings.local.json');
  try { return fs.realpathSync(file); } catch (_) { return file; }
}

/** One event. Returns { tell } (exit 2: the session reads it, or the event is blocked), { print } (stdout) or nothing. */
function handle(input, store, env) {
  const id = input.session_id, ev = input.hook_event_name, subagent = Boolean(input.agent_id);
  // the settings belong to the project folder; `cwd` follows every cd of the session
  const localFile = settingsFileOf(env.CLAUDE_PROJECT_DIR || input.cwd || '.');
  const limit = env[VAR];
  const mine = (lock) => Boolean(lock && lock.sessionId === id);

  /** Wait until this session's ConfigChange hook has seen a value; the reload itself follows that hook. */
  const waitSeen = (value, ms) => {
    const until = Date.now() + ms;
    do {
      if (store.readText(store.seenFile(id)) === JSON.stringify(value)) { sleep(400); return true; }
      sleep(100);
    } while (Date.now() < until);
    return false;
  };
  const putBack = (lock, value) => {
    store.setLimit(localFile, value, lock.existed);
    store.writeText(store.lockFile(localFile), JSON.stringify(Object.assign(lock, { undoneAt: Date.now() })));
    const ok = waitSeen(value, RELOAD_MS / 2);
    store.log(id, 'limit back' + (ok ? '' : ', reload not seen'));
  };

  if (ev === 'ConfigChange') {
    if (input.source && input.source !== 'local_settings') return null;
    let lock, value;
    try { lock = store.readLock(localFile); value = store.limitIn(localFile).value; } catch (_) { return { tell: 'the project settings cannot be read right now' }; }
    if (mine(lock)) { store.writeText(store.seenFile(id), JSON.stringify(value === undefined ? null : value)); return null; }
    if (limit === LOW) return null;                              // caught the low limit: it has to get the undo
    if (!lock && value !== LOW) return null;
    store.log(id, 'reload blocked, the limit is for ' + String((lock && lock.sessionId) || 'another session').slice(0, 8));
    return { tell: 'this limit is for another session of the folder' };
  }

  if (ev === 'PreCompact') {
    if (input.trigger !== 'auto') return null;
    const lock = store.readLock(localFile);
    if (mine(lock) && !subagent) { putBack(lock, lock.normal); return null; }
    if (limit !== LOW || (!subagent && contextTokens(input.transcript_path) >= STUCK_TOKENS)) return null;
    store.log(id, 'automatic compact blocked' + (subagent ? ' (subagent)' : ''));
    return { tell: 'this compact is for another session of the folder' };
  }

  if (subagent) return null;
  const req = store.readRequest(id);

  if (ev === 'SessionStart') {
    const out = { hookEventName: 'SessionStart', watchPaths: [store.requestFile(id)] };
    store.markListening(id);
    if (input.source === 'compact') {
      const lock = store.readLock(localFile);
      if (mine(lock)) {
        if (limit === LOW) putBack(lock, lock.normal === UNDO ? UNDO_AGAIN : lock.normal);   // the undo before the compact did not get through
        store.releaseLock(lock);
      }
      const byHand = req && req.phase === 'failed' && req.manual && Date.now() - req.failedAt < MANUAL_MS;
      if (req && req.checkpoint && (req.phase === 'compacting' || byHand)) {
        out.additionalContext = restoreText(req.checkpoint);
        store.setPhase(id, req, 'done', { manual: false });
      }
    } else store.prune(Date.now());
    const file = store.lockFile(localFile);
    if (store.sweepLock(file, Date.now()) === 'undone') { sleep(SETTLE_MS + 200); store.sweepLock(file, Date.now()); }
    return { print: JSON.stringify({ hookSpecificOutput: out }) };
  }

  if (!req) return null;

  if (ev === 'FileChanged') {
    if (req.phase !== 'requested' || path.basename(String(input.file_path)) !== id + '.json' || !store.takeRequest(id, req)) return null;
    store.setPhase(id, req, 'saving');
    return { tell: SAVE_TEXT };
  }

  if (ev !== 'Stop') return null;
  if (req.phase === 'requested') {                               // a session without the watch: the end of its turn will do
    if (!store.takeRequest(id, req)) return null;
    store.setPhase(id, req, 'saving');
    return { tell: SAVE_TEXT };
  }
  if (req.phase === 'saving') {
    const cut = cutCheckpoint(String(input.last_assistant_message || ''));
    if (!cut.body) {
      if (req.asked) { store.setPhase(id, req, 'failed', { reason: cut.reason }); return null; }
      store.setPhase(id, req, 'saving', { asked: true });
      return { tell: '[Session Board] Not usable: ' + cut.reason + '.\n\n' + SAVE_TEXT };
    }
    const checkpoint = saveCheckpoint(store.root, id, cut.body, input);
    const normal = limit !== undefined && limit !== LOW ? limit : UNDO;
    let lock = null;
    try {
      lock = store.takeLock(localFile, { sessionId: id, pid: req.pid, normal }, LOCK_WAIT_MS);
      if (!lock) { store.setPhase(id, req, 'failed', { checkpoint, manual: true, reason: 'another session of this folder was being recycled for too long' }); return null; }
      store.unlink(store.seenFile(id));
      store.setLimit(localFile, LOW, lock.existed);
      if (!waitSeen(LOW, RELOAD_MS)) throw new Error('the session did not reload its settings');
    } catch (e) {
      try { if (lock) { putBack(lock, normal); store.releaseLock(lock); } } catch (_) { /* the lock stays, and a sweep finishes it */ }
      store.setPhase(id, req, 'failed', { checkpoint, manual: true, reason: String(e.message || e) });
      return null;
    }
    store.setPhase(id, req, 'compacting', { checkpoint });
    return { tell: '[Session Board] The checkpoint is saved. Go on with the next step; the context is compacted on the way.' };
  }
  if (req.phase === 'compacting') {                              // a whole turn went by without a compact
    const lock = store.readLock(localFile);
    if (mine(lock)) { putBack(lock, lock.normal); store.releaseLock(lock); }
    store.setPhase(id, req, 'failed', { manual: true, reason: 'the session did not compact' });
  } else if (req.phase === 'failed' && req.manual) store.setPhase(id, req, 'failed', { manual: false });   // it went on working: the checkpoint is out of date
  return null;
}

function main() {
  let input = null;
  try { input = JSON.parse(fs.readFileSync(0, 'utf8')); } catch (_) { return; }
  if (!input || !SESSION_ID_RE.test(String(input.session_id || ''))) return;
  const store = createStore(__dirname);
  try {
    const r = handle(input, store, process.env);
    if (r && r.print) process.stdout.write(r.print);
    if (r && r.tell) { process.stderr.write(r.tell + '\n'); process.exitCode = 2; }
  } catch (e) {
    store.log(input.session_id, input.hook_event_name + ' ERROR ' + String((e && e.stack) || e));
    const guard = input.hook_event_name === 'ConfigChange' || (input.hook_event_name === 'PreCompact' && process.env[VAR] === LOW);
    process.exitCode = guard ? 2 : 0;
  }
}

if (require.main === module) main();

module.exports = { HOOK_VERSION, VAR, LOW, BEGIN, END, SAVE_TEXT, ACTIVE, createStore, formatLike, expired, pidAlive };
