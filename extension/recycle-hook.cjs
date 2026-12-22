'use strict';
/*
 * Recycle context, the hook side. Claude Code runs this file as a hook (the board copies it to
 * DATA_DIR/recycle/hook.cjs and registers it for six events); the board requires it for the
 * records both sides read. It is the one owner of their format:
 *
 *   requests/<session>.json      { id, phase, pid, at, times, reason, checkpoint, normal, manual, failedAt }
 *   requests/<session>.<id>.taken   left by the one hook run that took the request
 *   listening/<session>.json     { at, v }: this session's start or last folder change named its request file to watch
 *   locks/<hash>.json            the settings file of one project folder, while a limit of ours is in it
 *   locks/<hash>.json.busy       someone takes, undoes or releases that lock right now
 *   seen/<session>               the last limit the session's own ConfigChange hook saw
 *   checkpoints/<session>/*.md
 *
 *   click ──▶ requested ──FileChanged (or the end of the turn)──▶ saving: the session is told to pause
 *     and to end its turn with a checkpoint ──Stop──▶ file written, folder locked, limit low: compacting
 *     ──next request──▶ Claude Code compacts; PreCompact puts the limit back before it runs
 *     ──SessionStart(compact)──▶ key and lock gone, checkpoint into the fresh context: done
 *   no checkpoint, no reload, no compact, process gone ──▶ failed, with the reason
 *
 * Claude Code drops the watched files that a hook named when the session changes its folder, so
 * CwdChanged names the request file again; without it an idle session sees no click after a cd.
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
const path = require('path');
const crypto = require('crypto');

const HOOK_VERSION = 2;                        // a board only replaces an installed hook of the same or a lower version
const VAR = 'CLAUDE_CODE_AUTO_COMPACT_WINDOW';
const LOW = '100001';                          // Claude Code takes 100000 and up; the odd number is ours, so a limit the user set is never taken for it
const UNDO = 'auto';
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACTIVE = new Set(['requested', 'saving', 'compacting']);

const PICKUP_MS = 60 * 1000;                   // an idle session that listens takes a request within a second or two
const SAVING_MS = 60 * 60 * 1000;              // the pause waits for the command that runs
const WAKE_MS = 20 * 1000;                     // a session told to save is busy within a few seconds
const COMPACTING_MS = 5 * 60 * 1000;
const LOCK_STALE_MS = 3 * 60 * 1000;
const LOCK_WAIT_MS = 60 * 1000;                // for another session of the folder, which needs about 15 s
const BUSY_STALE_MS = 30 * 1000;               // one step on a lock takes milliseconds, a few seconds when Windows refuses a write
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

/**
 * Why an active request is over without a result, or null while it may still get one. `status` is the
 * session's as the board reads it: undefined when it is not among the running ones, 'unknown' after a failed poll.
 */
function expired(req, o) {
  if (!req || !ACTIVE.has(req.phase)) return null;
  if (!o.alive) return 'the session ended';
  const age = o.now - Number((req.times && req.times[req.phase]) || req.at || 0);
  if (req.phase === 'requested') return age > PICKUP_MS && (o.status === 'idle' || o.status === undefined) ? 'the session did not take the request; click again while it works' : null;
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
  /** To a temp name and then a rename, so no reader meets half a file. `check` runs right before every try of the rename and can call it off. */
  function writeText(file, text, check) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex');
    try {
      fs.writeFileSync(tmp, text);
      return retry(() => {
        if (check && !check()) { fs.unlinkSync(tmp); return false; }
        fs.renameSync(tmp, file);
        return true;
      });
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

  /**
   * `unchanged`: write only while the file still holds the request as this copy has it, and return
   * null when another writer moved it on. The board's poll reads first and writes later; the hook's
   * own write always wins, as it may have lowered a limit by then.
   */
  function setPhase(id, req, phase, extra, unchanged) {
    const now = Date.now(), was = req.phase, at = req.times && req.times[was];
    const next = Object.assign({}, req, { phase, times: Object.assign({}, req.times, { [phase]: now }) }, extra);
    if (phase === 'failed') next.failedAt = now;
    const same = () => { const cur = readRequest(id); return Boolean(cur && cur.id === req.id && cur.phase === was && (cur.times && cur.times[was]) === at); };
    if (!writeText(requestFile(id), JSON.stringify(next), unchanged ? same : null)) return null;
    Object.assign(req, next);
    log(id, 'phase ' + phase + (req.reason && phase === 'failed' ? ': ' + req.reason : ''));
    return req;
  }

  /** The folder has to be there before Claude Code starts to watch a file in it: in a missing one it sees nothing later either. */
  function markListening(id) {
    fs.mkdirSync(dir('requests'), { recursive: true });
    writeJson(listeningFile(id), { at: Date.now(), v: HOOK_VERSION });
  }
  /** Null also for a mark of version 1, which did not set the watch again after a folder change: it may be gone. */
  function listeningSince(id) { const r = readJson(listeningFile(id)); return r && Number(r.v) >= 2 && Number(r.at) > 0 ? Number(r.at) : null; }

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

  /**
   * Taking, undoing and releasing a lock each read it and the settings, then write both, and the
   * hooks and boards of several windows do so at once: one at a time per folder, under a mark file.
   * Throws EBUSY when another one is at it (the hook waits some seconds, the board comes back).
   */
  function exclusively(lock, fn) {
    const busy = lock + '.busy', token = process.pid + '-' + crypto.randomBytes(4).toString('hex');
    const mark = () => { try { return createOnly(busy, token); } catch (e) { if (e.code === 'EPERM' || e.code === 'EACCES') return false; throw e; } };   // Windows, while the last one is being removed
    for (let i = 0; !mark(); i++) {
      let age = 0;
      try { age = Date.now() - fs.statSync(busy).mtimeMs; } catch (_) { /* just gone */ }
      if (age > BUSY_STALE_MS) {                                 // left by a crash; of two that see it, one rename succeeds
        const old = busy + '.old-' + token;
        try { fs.renameSync(busy, old); fs.unlinkSync(old); } catch (_) { /* the other one has it */ }
        continue;
      }
      if (i >= patience * 2) throw Object.assign(new Error('the settings of this folder are in use'), { code: 'EBUSY' });
      sleep(50);
    }
    try { return fn(); } finally { if (readText(busy) === token) unlink(busy); }
  }
  /** Run `fn` while the folder still belongs to this very lock; false when it does not any more. */
  function owning(lock, fn) {
    return exclusively(lockFile(lock.localFile), () => {
      const now = readLock(lock.localFile);
      if (!now || now.sessionId !== lock.sessionId || now.at !== lock.at) return false;
      fn();
      return true;
    });
  }

  /** The folder's lock for this session, or null when others hold it for longer than `waitMs`. */
  function takeLock(localFile, rec, waitMs) {
    const until = Date.now() + waitMs, file = lockFile(localFile);
    for (;;) {
      let lock = null;
      try {
        lock = exclusively(file, () => {
          sweep(file, Date.now());
          if (readText(file) !== null) return null;
          const now = limitIn(localFile);
          // the low limit without a lock is left over; `auto` may be the user's own and goes back as it was
          const mine = Object.assign({ at: Date.now(), localFile, existed: now.existed, before: now.value === LOW ? undefined : now.value }, rec);
          writeJson(file, mine);
          return mine;
        });
      } catch (e) { if (e.code !== 'EBUSY') throw e; }
      if (lock) return lock;
      if (Date.now() >= until) return null;
      sleep(250);
    }
  }
  const lowerLimit = (lock) => owning(lock, () => setLimit(lock.localFile, LOW, lock.existed));
  /** `value` is the limit from before; undefined takes the key out for the moment. */
  const undoLimit = (lock, value) => owning(lock, () => {
    setLimit(lock.localFile, value, lock.existed);
    writeJson(lockFile(lock.localFile), Object.assign(lock, { undoneAt: Date.now() }));
  });
  /** The key out, then the lock: in this order nobody takes the folder while a value of ours is in it. */
  function release(lock) {
    setLimit(lock.localFile, lock.before, lock.existed);
    unlink(lockFile(lock.localFile));
  }
  const releaseLock = (lock) => owning(lock, () => release(lock));

  /**
   * A lock whose owner is gone, or that is older than any cycle: first the undo, for every session
   * that caught the low limit, and some seconds later the key and the lock. Returns 'undone',
   * 'released' or null. The board calls it at its poll, the hook at every session start.
   */
  function sweepLock(file, now) { return readText(file) === null ? null : exclusively(file, () => sweep(file, now)); }
  function sweep(file, now) {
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
    release(lock);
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
    readLock, limitIn, setLimit, takeLock, lowerLimit, undoLimit, releaseLock, sweepLock, sweepLocks, unlink, log, prune };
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

/** Git's answer, or null when it gives none: no repository, an error, or nothing within four seconds. */
function git(cwd, args) {
  try { return require('child_process').execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 4000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trimEnd(); } catch (_) { return null; }
}

/** What the board can tell for sure, under what the session wrote. */
function factsOf(input) {
  const lines = ['Folder: ' + input.cwd];
  const branch = git(input.cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (branch) {
    const status = git(input.cwd, ['status', '--short']);
    const changed = status === null ? null : status.split('\n').filter(Boolean);
    lines.push('Branch: ' + branch + ' at ' + (git(input.cwd, ['rev-parse', '--short', 'HEAD']) || 'unknown'));
    // a status that did not answer says nothing about the changes, so the fresh context is not told there are none
    lines.push('Uncommitted: ' + (changed === null ? 'unknown, git status did not answer'
      : changed.length ? changed.length + ' files\n' + changed.slice(0, 20).join('\n') : 'nothing'));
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
    + ' you wrote for it. Where the summary above differs from it, the checkpoint is right; it also goes before any other notice about restoring a checkpoint. '
    + 'What was done or said after the checkpoint is only in the summary, and that goes first. '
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
  /**
   * The limit from before, and whether the session has loaded it. `again`: it is in the file already
   * and was not loaded, so the key goes out first, because the same text would be no change.
   */
  const putBack = (lock, again) => {
    let ok = true;
    for (const value of again ? [undefined, lock.normal] : [lock.normal]) {
      store.unlink(store.seenFile(id));
      store.undoLimit(lock, value);
      ok = waitSeen(value === undefined ? null : value, RELOAD_MS / 2);
    }
    store.log(id, 'limit back' + (ok ? '' : ', reload not seen'));
    return ok;
  };
  /** The end of a cycle. While the session still has the low limit, the lock and the undo stay for a sweep: it may load it yet. */
  const finish = (lock, low) => { if (!low || putBack(lock, Boolean(lock.undoneAt))) store.releaseLock(lock); };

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
    if (mine(lock) && !subagent) { putBack(lock, false); return null; }
    if (limit !== LOW || (!subagent && contextTokens(input.transcript_path) >= STUCK_TOKENS)) return null;
    store.log(id, 'automatic compact blocked' + (subagent ? ' (subagent)' : ''));
    return { tell: 'this compact is for another session of the folder' };
  }

  if (subagent) return null;
  /** Claude Code's answer with the file to watch; every one replaces the list of the one before. */
  const watch = () => { store.markListening(id); return { hookEventName: ev, watchPaths: [store.requestFile(id)] }; };
  const print = (out) => ({ print: JSON.stringify({ hookSpecificOutput: out }) });
  if (ev === 'CwdChanged') return print(watch());                // a click that comes meanwhile waits for the end of the turn

  const req = store.readRequest(id);

  if (ev === 'SessionStart') {
    const out = watch();
    if (input.source === 'compact') {
      const lock = store.readLock(localFile);
      if (mine(lock)) finish(lock, limit === LOW);               // low still: the undo before the compact did not get through
      const byHand = req && req.phase === 'failed' && req.manual && Date.now() - req.failedAt < MANUAL_MS;
      if (req && req.checkpoint && (req.phase === 'compacting' || byHand)) {
        out.additionalContext = restoreText(req.checkpoint);
        store.setPhase(id, req, 'done', { manual: false });
      }
    } else {
      if (req && ACTIVE.has(req.phase)) store.setPhase(id, req, 'failed', { manual: false, reason: 'the session was restarted' });   // it was for the process before this one
      store.prune(Date.now());
    }
    const file = store.lockFile(localFile);
    if (store.sweepLock(file, Date.now()) === 'undone') { sleep(SETTLE_MS + 200); store.sweepLock(file, Date.now()); }
    return print(out);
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
      store.lowerLimit(lock);
      if (!waitSeen(LOW, RELOAD_MS)) throw new Error('the session did not reload its settings');
    } catch (e) {
      try { if (lock) finish(lock, true); } catch (_) { /* the lock stays, and a sweep finishes it */ }
      store.setPhase(id, req, 'failed', { checkpoint, manual: true, reason: String(e.message || e) });
      return null;
    }
    store.setPhase(id, req, 'compacting', { checkpoint });
    return { tell: '[Session Board] The checkpoint is saved. Go on with the next step; the context is compacted on the way.' };
  }
  if (req.phase === 'compacting') {                              // a whole turn went by without a compact
    const lock = store.readLock(localFile);
    if (mine(lock)) finish(lock, limit === LOW);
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

module.exports = { HOOK_VERSION, VAR, LOW, BEGIN, END, SAVE_TEXT, ACTIVE, MANUAL_MS, createStore, formatLike, expired, pidAlive };
