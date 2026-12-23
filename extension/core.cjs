'use strict';
/**
 * Data layer for Session Board.
 *
 * Live sessions come from `claude agents --json` (the built-in agent view renders only
 * background sessions, but the JSON lists every one). Each row is enriched with transcript
 * facts (context tokens, title, last prompt) and the VS Code window it runs in; sessions
 * can be jumped to, ended, and searched across every transcript on disk. Shared by
 * server.cjs (browser page) and extension.js (VS Code sidebar).
 *
 * Windows first: the window mapping (Win32_Process + VS Code's exthost.log) and ending a
 * session (taskkill) are Windows-only; listing, titles, tokens and search work anywhere
 * ripgrep and the claude CLI exist.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { createNotesStore, writeJsonAtomic } = require('./notes.cjs');
const { createRecycle } = require('./recycle.cjs');
const { createGroupsStore } = require('./groups.cjs');

const PKG = require('./package.json');
const EXTENSION_ID = PKG.publisher + '.' + PKG.name;

const CLAUDE_DIR = path.join(os.homedir(), '.claude');
const PROJECTS_DIR = process.env.SB_PROJECTS_DIR || path.join(CLAUDE_DIR, 'projects');   // overridable for the tests
const SESSIONS_DIR = process.env.SB_SESSIONS_DIR || path.join(CLAUDE_DIR, 'sessions');   // overridable for the tests
const CODE_LOGS_DIR = path.join(
  process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Code', 'logs');
const VSCODE_EXTENSIONS_JSON = process.env.SB_VSCODE_EXTENSIONS_JSON || path.join(os.homedir(), '.vscode', 'extensions', 'extensions.json');   // overridable for the tests
// VS Code's user dir of the default profile; its globalStorage/state.vscdb holds every extension's
// globalState, Claude Code's archive among it. SB_CODE_USER_DIR points the tests at a temp dir.
const CODE_USER_DIR = process.env.SB_CODE_USER_DIR || (process.platform === 'win32'
  ? path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Code', 'User')
  : process.platform === 'darwin'
    ? path.join(os.homedir(), 'Library', 'Application Support', 'Code', 'User')
    : path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'Code', 'User'));
const CLAUDE_CODE_STATE_DB = path.join(CODE_USER_DIR, 'globalStorage', 'state.vscdb');
const CLAUDE_CODE_STATE_KEYS = ['Anthropic.claude-code', 'anthropic.claude-code'];   // the Memento row of the extension
const CLAUDE_ARCHIVE_TTL_MS = Number(process.env.SB_CLAUDE_ARCHIVE_TTL_MS) || 30000;

const TAIL_BYTES = 512 * 1024;       // context-guard reads the same window
const TITLE_TAIL_BYTES = 256 * 1024; // ai-title / last-prompt lines sit near the end
const MESSAGE_TAIL_BYTES = 4 * 1024 * 1024; // the second look for the last message when the tail above holds none
const AGENTS_TIMEOUT_MS = 20000;
const INDEX_TTL_MS = 60000;          // live-row transcript filename index refresh
const PROCESS_TREE_MIN_INTERVAL_MS = 10000;
const INSTALLED_TTL_MS = 60000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EXTENSION_ID_RE = /^[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9-]*$/i;
const IS_WINDOWS = process.platform === 'win32';

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/** Child processes must not look like nested Claude sessions. */
function strippedEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k === 'CLAUDECODE' || k.startsWith('CLAUDE_')) continue;
    env[k] = v;
  }
  return env;
}

/**
 * execFile as a promise that never throws: { code, signal, stdout, stderr, timedOut, killed, notStarted }.
 * `notStarted`: there was no process at all (no such file, no right to run it, not a program).
 */
function run(cmd, args, opts) {
  return new Promise((resolve) => {
    const done = (err, stdout, stderr) => resolve({
      code: err ? (typeof err.code === 'number' ? err.code : -1) : 0,
      signal: (err && err.signal) || null,
      stdout: String(stdout || ''),
      stderr: String(stderr || '') + (err && typeof err.code !== 'number' ? ' ' + String(err.message || err) : ''),
      timedOut: Boolean(err && err.killed && err.signal === 'SIGTERM' && opts && opts.timeout),
      killed: Boolean(err && err.killed),
      notStarted: Boolean(err && /^spawn/.test(err.syscall || '')),
    });
    let child;
    try {
      child = execFile(cmd, args, Object.assign({
        env: strippedEnv(), windowsHide: true, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8',
      }, opts || {}), done);
    } catch (e) { done(e); return; }              // Node throws for a file that is no program, instead of calling back
    if (opts && opts.onChild) opts.onChild(child);
  });
}

// ---------------------------------------------------------------------------------------
// Which Claude Code answers
// ---------------------------------------------------------------------------------------
//
// The Claude Code extension ships its own binary and updates itself; the `claude` on PATH can
// be months older or missing. The host names the extension's binary, and PATH is what is left
// without it (the browser page, an extension that ships none). When the one that is asked is too
// old, does not start or crashes, the other one gets the question. Being too old lasts until the
// next update, so the other one is then asked first from there on; a crash can be over at the
// next question.

const TOO_OLD_RE = /unknown option '--|Unsupported control request subtype/i;

let claudeResolver = null;   // () => path of the extension's binary, or null
let claudeRefused = null;    // the extension's binary that was too old while `claude` on PATH was not

function setClaudeCommand(resolver) { claudeResolver = resolver || null; claudeRefused = null; }

/** The extension's binary, or null. Asked on every call: the extension can come, or its folder go, while the board runs. */
function bundledClaude() {
  const file = claudeResolver ? claudeResolver() : null;
  return file && fs.existsSync(file) ? file : null;
}

/** The binary to ask first. */
function claudeCommand() {
  const file = bundledClaude();
  return file && file !== claudeRefused ? file : 'claude';
}

/** The folder of the installed Claude Code extension by VS Code's own list, or null. */
function installedClaudeFolder() {
  try {
    const e = JSON.parse(fs.readFileSync(VSCODE_EXTENSIONS_JSON, 'utf8')).find((x) => x && x.identifier && String(x.identifier.id).toLowerCase() === 'anthropic.claude-code');
    return e && e.relativeLocation ? path.join(path.dirname(VSCODE_EXTENSIONS_JSON), String(e.relativeLocation)) : null;
  } catch (_) { return null; }                    // no list, or not one we can read
}

/**
 * Whether Windows finds the command on PATH. A child process looks, with a time limit: one dead
 * network drive on PATH holds a file lookup for many seconds, and the extension host is shared.
 */
async function onPath(command) {
  const r = await run(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'where.exe'), [command], { timeout: 5000 });
  return r.code !== 1;                            // 1 is "not found"; no answer in time leaves it open
}

/**
 * One run of one binary: run()'s result and the `command`. A program is started by its path,
 * without a shell, as cmd.exe would expand a %NAME% in it. `claude` from PATH can be a .cmd,
 * which needs the shell, and shell mode passes everything unquoted. The shell starts even when
 * there is no `claude`, so after a failure PATH is looked at. Past the time limit its process
 * tree is ended, and the answer does not wait for that to work.
 */
async function launchClaude(command, args, opts) {
  const direct = !IS_WINDOWS || /\.exe$/i.test(command);
  const word = (s) => (direct || /^[\w./:=-]+$/.test(s) ? s : '"' + s + '"');
  let timer = null;
  let timedOut = false;
  let giveUp;
  const late = new Promise((resolve) => { giveUp = resolve; });
  const answer = run(word(command), args.map(word), {
    cwd: opts.cwd, shell: !direct,
    onChild: (child) => {
      if (child.stdin) {                          // none when the system has no file handles left
        child.stdin.on('error', () => { /* it ended without reading */ });
        child.stdin.end(opts.input || '');
      }
      timer = setTimeout(() => {                  // the tree: with a shell the child is cmd.exe
        timedOut = true;
        killTree(child.pid).then(() => giveUp({ code: -1, stdout: '', stderr: '', killed: true, notStarted: false }));
      }, opts.timeoutMs);
    },
  });
  const r = await Promise.race([answer, late]);
  clearTimeout(timer);
  if (!direct && !timedOut && r.code !== 0 && !path.isAbsolute(command)) r.notStarted = !(await onPath(command));
  return Object.assign(r, { timedOut, command });
}

/**
 * Whether the binary itself failed. Claude Code ends with 1 on an error of its own. -1: no process, or ended by
 * a signal; 3: Bun's crash report; 134: abort(); 2 or 127: sh with a file that is no program.
 */
function broke(r) { return r.code !== 0 && r.code !== 1; }

/** Whether a run says anything about the question: not when the binary did not start, crashed or does not know the request. */
function canAnswer(r, requestId) {
  if (r.timedOut) return true;
  if (broke(r)) return false;
  const reply = requestId ? findControlResponse(r.stdout, requestId) : null;   // only the reply: a session's title may quote the same words
  return !TOO_OLD_RE.test(reply ? String(reply.error || '') : r.code !== 0 ? r.stderr : '');
}

/** Whether a run answered the question. */
function answered(r, opts) {
  if (r.timedOut || broke(r)) return false;
  const reply = opts.requestId ? findControlResponse(r.stdout, opts.requestId) : null;
  if (opts.requestId) return Boolean(reply && reply.subtype === 'success');
  return opts.reads ? opts.reads(r.stdout) : r.code === 0;   // signed out, `auth status` prints its answer and ends with 1
}

/**
 * Ask Claude Code. `opts`: timeoutMs, input (its stdin), requestId (of a control request in it), reads
 * (whether an output is what was asked for: any program can be called `claude`), cwd, command (tests
 * name one, and nothing else is tried).
 */
async function askClaude(args, opts) {
  if (opts.command) return launchClaude(opts.command, args, opts);
  const first = claudeCommand();
  const r = await launchClaude(first, args, opts);
  // `claude` on PATH only stands in for the extension's binary, so an error of its own gives the question back as
  // well; cmd.exe tells no more than that about a file that is no program
  if (first === 'claude' ? r.timedOut || answered(r, opts) : canAnswer(r, opts.requestId)) return r;
  const other = first === 'claude' ? bundledClaude() : 'claude';
  if (!other) return r;
  const second = await launchClaude(other, args, opts);
  // one that fails as well changes nothing, or two that each know a part would take turns; only a `claude` that is gone hands back
  if (!answered(second, opts) && !(first === 'claude' && r.notStarted)) return r;
  claudeRefused = other === 'claude' && !broke(r) ? first : null;
  return second;
}

function lateText(timeoutMs) { return 'claude did not answer within ' + Math.round(timeoutMs / 1000) + ' s'; }

/** What a failed run means for the user: too old, missing, crashed, or the CLI's own `line`. The remedy fits the binary that ran. */
function claudeFailure(line, r) {
  const own = path.isAbsolute(r.command);
  const update = own ? 'update the Claude Code extension'
    : claudeResolver ? 'install or update the Claude Code extension, or run `claude update`' : 'run `claude update`';
  if (/Unsupported control request subtype/i.test(line)) return 'this Claude Code does not report usage to Session Board: ' + update + '; if it is up to date, update Session Board';
  if (TOO_OLD_RE.test(line)) return 'Claude Code is too old for Session Board: ' + update;
  if (!own && r.notStarted && (IS_WINDOWS || /ENOENT/.test(r.stderr))) {   // Windows says it in the system language
    return 'Claude Code was not found: ' + (claudeResolver ? 'install the Claude Code extension, or ' : '') + 'put the `claude` command on your PATH';
  }
  if (r.signal || r.code === 134 || r.code >= 0xC0000000 || /Bun has crashed/.test(r.stderr)) {
    return 'Claude Code crashed (' + (r.signal || 'exit code ' + (r.code >= 0xC0000000 ? '0x' + r.code.toString(16).toUpperCase() : r.code)) + '): ' + update;
  }
  return line;
}

// ---------------------------------------------------------------------------------------
// Transcript facts for live rows
// ---------------------------------------------------------------------------------------

function readTail(file, bytes) {
  let stat;
  try { stat = fs.statSync(file); } catch (_) { return null; }
  if (!stat.isFile() || stat.size === 0) return null;
  const start = Math.max(0, stat.size - bytes);
  const length = stat.size - start;
  let fd = null;
  try {
    const buf = Buffer.alloc(length);
    fd = fs.openSync(file, 'r');
    const bytesRead = fs.readSync(fd, buf, 0, length, start);
    let text = buf.subarray(0, bytesRead).toString('utf8');
    if (start > 0) {
      const nl = text.indexOf('\n');
      text = nl === -1 ? '' : text.slice(nl + 1); // drop the partial first line
    }
    return text;
  } catch (_) {
    return null;                                  // a failure after stat costs one row, not the poll
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch (_) { /* ignore */ } }
  }
}

/**
 * Live context size: input + cache_creation + cache_read tokens of the last assistant
 * message in the transcript, and its model, read from the file tail only. Both null when unknown.
 * Lifted from ~/.claude/hooks/context-guard/context-guard.cjs; zero-usage trailers skipped.
 */
function contextOf(transcriptPath) {
  const none = { tokens: null, model: null };
  const text = readTail(transcriptPath, TAIL_BYTES);
  if (text == null) return none;
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line || line.indexOf('"usage"') === -1) continue;
    let obj;
    try { obj = JSON.parse(line); } catch (_) { continue; }
    if (!obj || obj.type !== 'assistant') continue;
    const usage = obj.message && obj.message.usage;
    if (!usage || typeof usage !== 'object') continue;
    const total = num(usage.input_tokens)
      + num(usage.cache_creation_input_tokens)
      + num(usage.cache_read_input_tokens);
    if (total > 0) return { tokens: total, model: modelName(obj.message.model) };
  }
  return none;
}

/** A model's plain name: `us.anthropic.claude-opus-5-5-20260101-v1:0` and `claude-opus-5-5[1m]` are both claude-opus-5-5. */
function modelName(name) {
  const m = /claude-[a-z0-9-]+/.exec(String(name || '').toLowerCase());
  return m ? m[0].replace(/-v\d+$/, '').replace(/-\d{8}$/, '') : null;
}

/**
 * Claude Code's generated title (`ai-title` lines), the name set with /rename
 * (`custom-title` lines, re-emitted per turn like the generated one) and the last prompt;
 * newest of each wins.
 */
function titleFromTranscript(transcriptPath) {
  const text = readTail(transcriptPath, TITLE_TAIL_BYTES);
  if (text == null) return { title: null, customTitle: null, lastPrompt: null, lastMessageAt: null };
  const lines = text.split('\n');
  let messageAt = lastMessageAtOf(lines);
  // one message larger than the tail leaves no whole message line in it: look once in a larger tail
  // (a transcript that fits into the first tail has nothing more to show)
  if (messageAt == null && largerThan(transcriptPath, TITLE_TAIL_BYTES)) messageAt = lastMessageAt(readTail(transcriptPath, MESSAGE_TAIL_BYTES));
  let title = null;
  let customTitle = null;
  let lastPrompt = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line) continue;
    if (!title && line.indexOf('"ai-title"') !== -1) {
      try { const o = JSON.parse(line); if (o && o.aiTitle) title = String(o.aiTitle); } catch (_) { /* skip */ }
    }
    if (!customTitle && line.indexOf('"custom-title"') !== -1) {
      try { const o = JSON.parse(line); if (o && o.customTitle) customTitle = String(o.customTitle); } catch (_) { /* skip */ }
    }
    if (!lastPrompt && line.indexOf('"last-prompt"') !== -1) {
      try {
        const o = JSON.parse(line);
        if (o && o.lastPrompt) lastPrompt = String(o.lastPrompt).replace(/\s+/g, ' ').trim();
      } catch (_) { /* skip */ }
    }
    if (title && customTitle && lastPrompt) break;
  }
  return { title, customTitle, lastPrompt, lastMessageAt: messageAt };
}

/*
 * The time of the last message in a transcript tail, read the way Claude Code reads it for its
 * own session list: the last line whose top-level type is user or assistant and whose top-level
 * timestamp is a date. The two substring tests only pick the lines worth parsing; a line cut by
 * the tail boundary, a nested match and a timestamp that is no date are passed over.
 */
function lastMessageAtOf(lines) {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line || line.indexOf('"timestamp":') === -1) continue;
    if (line.indexOf('"type":"user"') === -1 && line.indexOf('"type":"assistant"') === -1) continue;
    let o = null;
    try { o = JSON.parse(line); } catch (_) { continue; }
    if (!o || (o.type !== 'user' && o.type !== 'assistant') || typeof o.timestamp !== 'string') continue;
    const at = Date.parse(o.timestamp);
    if (Number.isFinite(at)) return at;
  }
  return null;
}

function lastMessageAt(text) { return text ? lastMessageAtOf(String(text).split('\n')) : null; }

function largerThan(file, bytes) { try { return fs.statSync(file).size > bytes; } catch (_) { return false; } }

/**
 * sessionId -> transcript path for live rows. Deriving the path from a session's cwd
 * matches only two thirds of sessions (drive-letter case and path mangling differ);
 * transcripts are named for their session id, so index by filename.
 */
let indexCache = { at: 0, map: new Map() };

function transcriptIndex() {
  if (Date.now() - indexCache.at < INDEX_TTL_MS) return indexCache.map;
  const map = new Map();
  for (const file of listTranscripts()) {
    const id = path.basename(file.path, '.jsonl');
    if (!map.has(id)) map.set(id, file.path);
  }
  indexCache = { at: Date.now(), map };
  return map;
}

/** Top-level transcripts of both roots (live first); subagent transcripts live one level deeper. */
function listTranscripts() {
  const out = [];
  const projectDirs = [];
  for (const root of transcriptRoots()) {
    let names = [];
    try { names = fs.readdirSync(root, { withFileTypes: true }); } catch (_) { continue; }
    for (const d of names) if (d.isDirectory()) projectDirs.push(path.join(root, d.name));
  }
  for (const dir of projectDirs) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch (_) { continue; }
    for (const name of names) {
      if (!name.endsWith('.jsonl')) continue;
      const full = path.join(dir, name);
      let st;
      try { st = fs.statSync(full); } catch (_) { continue; }   // deleted or unreadable: skipped
      if (!st.isFile()) continue;
      out.push({ path: full, size: st.size, mtime: st.mtimeMs });
    }
  }
  return out;
}

const factsCache = new Map(); // sessionId -> { key, tokens, title, customTitle, lastPrompt }

/** Claude Code's title sidecar: <project dir>/<id>/custom-title.json next to the transcript. */
function titleSidecar(file, sessionId) { return path.join(path.dirname(file), String(sessionId), 'custom-title.json'); }

/** The sidecar's title, or null when it is missing or unreadable. */
function readSidecarTitle(file, sessionId) {
  try {
    const o = JSON.parse(fs.readFileSync(titleSidecar(file, sessionId), 'utf8'));
    return o && typeof o.customTitle === 'string' && o.customTitle.trim() ? o.customTitle.trim() : null;
  } catch (_) { return null; }
}

/**
 * Tokens, titles, the last prompt and the time of the last message of a transcript, cached until the transcript or its title
 * sidecar changes. The Claude name is the newest custom-title line in the tail, else the
 * sidecar: the order Claude Code's own session list uses.
 */
function transcriptFacts(sessionId, file) {
  const empty = { tokens: null, model: null, title: null, customTitle: null, lastPrompt: null, lastMessageAt: null, mtime: null };
  if (!file) return empty;
  let stat;
  try { stat = fs.statSync(file); } catch (_) { return empty; }
  let sideAt = 0;
  try { sideAt = fs.statSync(titleSidecar(file, sessionId)).mtimeMs; } catch (_) { /* no sidecar */ }
  const key = stat.size + ':' + stat.mtimeMs + ':' + sideAt;
  const hit = factsCache.get(sessionId);
  if (hit && hit.key === key) return hit;
  const { tokens, model } = contextOf(file);
  const { title, customTitle: inTail, lastPrompt, lastMessageAt: messageAt } = titleFromTranscript(file);
  const customTitle = inTail || (sideAt ? readSidecarTitle(file, sessionId) : null);
  const facts = { key, tokens, model, title, customTitle, lastPrompt, lastMessageAt: messageAt, mtime: stat.mtimeMs };
  factsCache.set(sessionId, facts);
  return facts;
}

/**
 * Context marks. The compaction window comes from the user's settings.json: `limits` from the
 * top level, `models` from modelSettings, where /autocompact saves it and where it replaces the
 * other one for its model. Without a number (or with "auto") there is no percentage, only a token
 * count. The save mark comes from the context-guard hook's env var or defaults to 92% of the
 * compaction window.
 */
function thresholds() {
  let settings = null;
  try { settings = JSON.parse(fs.readFileSync(path.join(CLAUDE_DIR, 'settings.json'), 'utf8').replace(/^\uFEFF/, '')); } catch (_) { /* no settings */ }
  const size = (v) => (Number(v) > 0 && Number.isFinite(Number(v)) ? Number(v) : null);
  const fromEnv = size(process.env.CONTEXT_GUARD_THRESHOLD_TOKENS);
  const marks = (v) => { const compact = size(v); return { compact, save: fromEnv || (compact ? Math.round(compact * 0.92) : null) }; };
  const models = Object.create(null);
  for (const [name, m] of Object.entries((settings && settings.modelSettings) || {})) {
    const model = modelName(name);
    if (m && m.autoCompactWindow != null && model && (name === model || !(model in models))) models[model] = marks(m.autoCompactWindow);   // the plain name wins over a longer spelling
  }
  return { limits: marks(settings && settings.autoCompactWindow), models };
}

/** One session-registry record (`~/.claude/sessions/<pid>.json`) or null. */
function readRegistry(pid) {
  try {
    const rec = JSON.parse(fs.readFileSync(path.join(SESSIONS_DIR, pid + '.json'), 'utf8'));
    return rec && typeof rec === 'object' ? rec : null;
  } catch (_) {
    return null;
  }
}

function registryTimes() {
  const byId = new Map();
  let names = [];
  try { names = fs.readdirSync(SESSIONS_DIR); } catch (_) { return byId; }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    try {
      const rec = JSON.parse(fs.readFileSync(path.join(SESSIONS_DIR, name), 'utf8'));
      if (rec && rec.sessionId) {
        byId.set(rec.sessionId, {
          statusUpdatedAt: Number(rec.statusUpdatedAt) || Number(rec.updatedAt) || null,
          name: rec.name ? String(rec.name) : null,
          nameSource: rec.nameSource ? String(rec.nameSource) : null,   // "user" after /rename, else "derived"
        });
      }
    } catch (_) { /* skip unreadable record */ }
  }
  return byId;
}

// ---------------------------------------------------------------------------------------
// Session -> VS Code window
// ---------------------------------------------------------------------------------------

/**
 * A session's claude.exe is a child of its window's extension host, and VS Code logs each
 * window's extension-host pid under logs/<run>/window<N>/exthost/exthost.log. VS Code routes
 * a vscode:// URI to a specific window when the query carries windowId=<N>, and the handling
 * window force-focuses itself, so the whole jump is one `code --open-url` call.
 */
const parentByPid = new Map();      // claude.exe pid -> parent pid, evicted when the pid is gone
let exthostPids = new Set();
let windowByExthost = new Map();
let processTreeAt = 0;

async function runPowerShell(script, timeout) {
  if (!IS_WINDOWS) return { code: -1, stdout: '', stderr: 'PowerShell is Windows-only' };
  // SB_POWERSHELL lets a test point this at a missing executable to simulate an inspection failure.
  return run(process.env.SB_POWERSHELL || 'powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: timeout || 20000 });
}

async function refreshProcessTree() {
  processTreeAt = Date.now();
  const r = await runPowerShell(
    "$c = Get-CimInstance Win32_Process -Filter \"Name='claude.exe'\" | " +
    'Select-Object ProcessId, ParentProcessId; ' +
    "$e = Get-CimInstance Win32_Process -Filter \"Name='Code.exe'\" | " +
    "Where-Object { $_.CommandLine -like '*node.mojom.NodeService*' } | " +
    'Select-Object -ExpandProperty ProcessId; ' +
    '@{ claude = @($c); exthost = @($e) } | ConvertTo-Json -Compress -Depth 3');
  if (r.code !== 0) throw new Error(r.stderr.trim() || 'process tree query failed');
  const tree = JSON.parse(r.stdout);
  const seen = new Set();
  for (const row of tree.claude || []) {
    if (row && row.ProcessId) {
      parentByPid.set(Number(row.ProcessId), Number(row.ParentProcessId));
      seen.add(Number(row.ProcessId));
    }
  }
  for (const pid of [...parentByPid.keys()]) if (!seen.has(pid)) parentByPid.delete(pid); // pid reuse guard
  exthostPids = new Set((tree.exthost || []).map(Number));
}

function refreshWindowLog() {
  windowByExthost = new Map();
  let runs;
  try { runs = fs.readdirSync(CODE_LOGS_DIR).sort().reverse(); } catch (_) { return; }
  for (const runName of runs) {
    const runDir = path.join(CODE_LOGS_DIR, runName);
    let entries;
    try { entries = fs.readdirSync(runDir).filter((n) => /^window\d+$/.test(n)); } catch (_) { continue; }
    if (!entries.length) continue;               // CLI-only runs have no window dirs
    for (const name of entries) {
      let text;
      try { text = fs.readFileSync(path.join(runDir, name, 'exthost', 'exthost.log'), 'utf8'); } catch (_) { continue; }
      const win = Number(name.slice('window'.length));
      const re = /Extension host with pid (\d+) started/g;
      let m;
      while ((m = re.exec(text)) !== null) windowByExthost.set(Number(m[1]), win);
    }
    return;                                      // newest run with windows is the live instance
  }
}

/** The extension-host pid that owns a session process, or null. */
async function exthostForPid(pid) {
  if (!pid || !IS_WINDOWS) return null;
  const known = parentByPid.get(pid);
  const stale = known !== undefined && !exthostPids.has(known) && !parentByPid.has(known);
  if ((!parentByPid.has(pid) || stale) && Date.now() - processTreeAt > PROCESS_TREE_MIN_INTERVAL_MS) {
    try { await refreshProcessTree(); } catch (_) { return null; }
  }
  let cur = pid;
  for (let hops = 0; hops < 6; hops++) {           // subagents hang off another claude.exe
    const parent = parentByPid.get(cur);
    if (!parent) return null;
    if (exthostPids.has(parent)) return parent;
    cur = parent;
  }
  return null;
}

// SB_WINDOW_MAP = {"<pid>": {"windowId": N, "exthostPid": P}} gives a test's rows a window
// without PowerShell or exthost.log.
const WINDOW_MAP = (() => { try { return process.env.SB_WINDOW_MAP ? JSON.parse(process.env.SB_WINDOW_MAP) : null; } catch (_) { return null; } })();

async function windowForPid(pid) {
  if (WINDOW_MAP) {
    const w = WINDOW_MAP[String(pid)];
    return w && Number(w.windowId) ? { windowId: Number(w.windowId), exthostPid: Number(w.exthostPid) || 0 } : null;
  }
  const exthost = await exthostForPid(pid);
  if (!exthost) return null;
  if (!windowByExthost.has(exthost)) refreshWindowLog();
  const windowId = windowByExthost.get(exthost);
  return windowId ? { windowId, exthostPid: exthost } : null;
}

const WINDOW_LOG_RETRY_MS = 60000;
let windowLogMissAt = 0;

/**
 * The window number of an extension host, for the host asking about itself. A pid the log
 * does not name yet (the line is written a moment after the host starts) is looked up again
 * at most once a minute, so a host missing from the log does not re-read every window's log
 * on every poll.
 */
function windowIdForExthost(pid) {
  pid = Number(pid);
  if (WINDOW_MAP) {
    for (const k of Object.keys(WINDOW_MAP)) if (Number(WINDOW_MAP[k].exthostPid) === pid) return Number(WINDOW_MAP[k].windowId) || null;
    return null;
  }
  if (!windowByExthost.has(pid) && Date.now() - windowLogMissAt > WINDOW_LOG_RETRY_MS) {
    windowLogMissAt = Date.now();
    refreshWindowLog();
  }
  return windowByExthost.get(pid) || null;
}

/**
 * Whether the extension host behind a heartbeat still runs. A heartbeat stays fresh for a while
 * after its host died, and a host that is gone owns no folder and keeps no lifetime alive.
 * Under SB_WINDOW_MAP the hosts are made-up pids: alive unless the map says `dead`.
 */
function hostAlive(pid) {
  pid = Number(pid);
  if (WINDOW_MAP) {
    for (const k of Object.keys(WINDOW_MAP)) if (Number(WINDOW_MAP[k].exthostPid) === pid) return WINDOW_MAP[k].dead !== true;
    return true;
  }
  return pidAlive(pid);
}

// ---------------------------------------------------------------------------------------
// Board heartbeats: which windows run this extension, under which id
// ---------------------------------------------------------------------------------------

const HEARTBEAT_DIR = process.env.SB_HEARTBEAT_DIR || path.join(os.tmpdir(), 'claude-sessions-board');   // overridable for the tests
const HEARTBEAT_FRESH_MS = 45000;
const HEARTBEAT_KEEP_MS = 24 * 60 * 60 * 1000;   // an older record belongs to a window long closed; the readers delete it
const RUN_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;   // the name of one host lifetime: a random UUID

/**
 * One record per host and extension id; `name` is the window's workspace name, so other boards
 * can label its section; `focused` says whether that VS Code window has the OS focus, so the
 * other boards leave a notification to it; `root` is its first workspace folder (listedSessions);
 * `run` names this lifetime of the host, which a pid cannot: pids come around again (kept cards).
 */
function writeHeartbeat(exthostPid, extensionId, name, focused, version, root, run) {
  const id = EXTENSION_ID_RE.test(String(extensionId || '')) ? extensionId : EXTENSION_ID;
  try {
    fs.mkdirSync(HEARTBEAT_DIR, { recursive: true });
    const target = path.join(HEARTBEAT_DIR, 'board-' + exthostPid + '-' + id + '.json');
    const tmp = target + '.tmp.' + process.pid;
    const rec = { pid: exthostPid, at: Date.now(), id };
    if (typeof name === 'string' && name.trim()) rec.name = name.trim().slice(0, 200);
    if (typeof focused === 'boolean') rec.focused = focused;
    if (typeof version === 'string' && /^\d+\.\d+\.\d+/.test(version)) rec.version = version;
    if (typeof root === 'string' && root.trim()) rec.root = root.trim().slice(0, 1000);   // the window's first workspace folder: its ended sessions
    if (typeof run === 'string' && RUN_RE.test(run)) rec.run = run;
    fs.writeFileSync(tmp, JSON.stringify(rec));
    fs.renameSync(tmp, target);
  } catch (_) { /* best effort */ }
}

/**
 * Every record under HEARTBEAT_DIR as { name, rec }. On the way the reader deletes what no board
 * will read again: a record a day old or older (by its `at`, else by the file's mtime) and a
 * `.tmp.<pid>` file a writer left behind when it died between write and rename. Without that the
 * folder grew by one file per window start and every poll in every window parsed all of them. A
 * deletion that fails (another window got there first, or the name is still held) is retried on
 * the next read.
 */
function readHeartbeats() {
  let names = [];
  try { names = fs.readdirSync(HEARTBEAT_DIR); } catch (_) { return []; }
  const now = Date.now();
  const out = [];
  for (const name of names) {
    if (!name.startsWith('board-')) continue;
    const file = path.join(HEARTBEAT_DIR, name);
    if (!name.endsWith('.json')) {
      if (name.includes('.json.tmp.')) dropIfOld(file, now, null);
      continue;
    }
    let rec = null;
    try { rec = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { rec = null; }
    const at = rec && Number.isFinite(Number(rec.at)) ? Number(rec.at) : null;
    if (dropIfOld(file, now, at)) continue;
    if (rec && typeof rec === 'object') out.push({ name, rec });
  }
  return out;
}

/** Unlink `file` when `at` (else its mtime) lies HEARTBEAT_KEEP_MS or more in the past; true when it is gone or going. */
function dropIfOld(file, now, at) {
  let then = at;
  if (then === null) { try { then = fs.statSync(file).mtimeMs; } catch (_) { return true; } }
  if (now - then < HEARTBEAT_KEEP_MS) return false;
  try { fs.unlinkSync(file); } catch (_) { /* retried on the next read */ }
  return true;
}

/**
 * The newest `at` of a fresh heartbeat from another host that reports its window focused, or 0.
 * The notifier compares it with an event's time: a focused window that wrote after the event
 * has seen it and spoke; an older record may come from a window that has died since.
 */
function focusedPeerAt(ownExthostPid) {
  let best = 0;
  for (const { rec } of readHeartbeats()) {
    if (!rec || rec.focused !== true || Number(rec.pid) === Number(ownExthostPid)) continue;
    const at = Number(rec.at);
    if (!(Date.now() - at < HEARTBEAT_FRESH_MS)) continue;
    if (at > best) best = at;
  }
  return best;
}

/** The host lifetimes that are alive: the `run` of every fresh heartbeat whose host still runs (kept cards). */
function aliveRuns() {
  const out = new Set();
  for (const { rec } of readHeartbeats()) {
    if (!rec || typeof rec.run !== 'string' || !rec.run) continue;
    if (!(Date.now() - Number(rec.at) < HEARTBEAT_FRESH_MS)) continue;   // a missing `at` is never fresh
    if (hostAlive(rec.pid)) out.add(rec.run);
  }
  return out;
}

/** Workspace names of the hosts with a fresh heartbeat, by extension-host pid (the freshest record per pid). */
function heartbeatNames() {
  const out = new Map();
  const seenAt = new Map();
  for (const { rec } of readHeartbeats()) {
    const pid = Number(rec.pid);
    if (!pid || typeof rec.name !== 'string' || !rec.name) continue;
    if (!(Date.now() - Number(rec.at) < HEARTBEAT_FRESH_MS)) continue;   // a missing `at` is never fresh
    if (seenAt.has(pid) && seenAt.get(pid) >= Number(rec.at)) continue;
    seenAt.set(pid, Number(rec.at));
    out.set(pid, rec.name);
  }
  return out;
}

// ---------------------------------------------------------------------------------------
// Ended sessions per window: the list Claude Code's sidebar shows
// ---------------------------------------------------------------------------------------

/*
 * Claude Code (2.1.322, 2.1.323) lists, per window, the sessions in the folder of its project
 * root (the first workspace folder) under ~/.claude/projects, also under the root's real path:
 * every top-level <id>.jsonl there that is not in its archive and not programmatic. A git
 * worktree has a folder of its own and shows only in a window opened on it. Each board writes
 * its root into its heartbeat; listedSessions() turns every fresh heartbeat into that folder set
 * and sorts each transcript there once:
 *
 *   heartbeat { root } ──▶ folder keys of root and realpath(root)
 *   transcriptsByFolder() (one walk per 60 s: live and stowed maps) ──▶ candidates per folder
 *   skip: running, programmatic (unless Claude Code shows them), no user message
 *   archived in Claude Code, on the board, or stowed ──▶ `archived` (only when asked for)
 *   else                                             ──▶ `ended`
 *
 * A folder two heartbeats share goes to the lower window id; an id in two places shows once,
 * from its newest file.
 */

/** The folder name Claude Code uses under ~/.claude/projects: every character outside [A-Za-z0-9] becomes "-". */
function projectFolderName(p) { return String(p || '').replace(/[^A-Za-z0-9]/g, '-'); }
function folderKey(name) { return IS_WINDOWS ? String(name).toLowerCase() : String(name); }

/** The folder keys of a window root: its own path and, when it differs, its real path. */
function rootFolderKeys(root) {
  const keys = [folderKey(projectFolderName(root))];
  let real = null;
  try { real = fs.realpathSync.native(root); } catch (_) { /* gone or unreadable: the path as given */ }
  if (real) {
    const k = folderKey(projectFolderName(real));
    if (!keys.includes(k)) keys.push(k);
  }
  return keys;
}

let folderCache = { at: 0, live: new Map(), stowed: new Map() };

/** Transcripts grouped by folder key, live ones and the board's stowed ones apart; rebuilt at most once per INDEX_TTL_MS. */
function transcriptsByFolder() {
  if (Date.now() - folderCache.at < INDEX_TTL_MS) return folderCache;
  const liveRoot = transcriptRoots()[0];
  const live = new Map();
  const stowed = new Map();
  for (const f of listTranscripts()) {
    const map = liveRoot && isInside(f.path, liveRoot) ? live : stowed;   // the other root is the board archive
    const key = folderKey(path.basename(path.dirname(f.path)));
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(f);
  }
  folderCache = { at: Date.now(), live, stowed };
  return folderCache;
}

/** The JSON string that starts at text[start] (after its opening quote), or undefined when it does not close. */
function jsonStringAt(text, start) {
  let i = start;
  while (i < text.length) {
    if (text[i] === '\\') { i += 2; continue; }
    if (text[i] === '"') {
      try { return JSON.parse('"' + text.slice(start, i) + '"'); } catch (_) { return text.slice(start, i); }
    }
    i++;
  }
  return undefined;
}

/** The first string value of "key" in text ("key":"v" or "key": "v"), as Claude Code reads a head. */
function firstValue(text, key) {
  for (const p of ['"' + key + '":"', '"' + key + '": "']) {
    const at = text.indexOf(p);
    if (at === -1) continue;
    const v = jsonStringAt(text, at + p.length);
    if (v !== undefined) return v;
  }
  return undefined;
}

/** The last string value of "key" in text, as Claude Code reads a tail. */
function lastValue(text, key) {
  let best;
  let bestAt = -1;
  for (const p of ['"' + key + '":"', '"' + key + '": "']) {
    const at = text.lastIndexOf(p);
    if (at > bestAt) {
      const v = jsonStringAt(text, at + p.length);
      if (v !== undefined) { best = v; bestAt = at; }
    }
  }
  return best;
}

const HEAD_BYTES = 64 * 1024;
const PROGRAMMATIC_ENTRYPOINTS = new Set(['sdk-cli', 'sdk-ts', 'sdk-py']);
const DAEMON_KINDS = new Set(['daemon', 'daemon-worker']);

function readSlice(file, start, length) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(Math.max(0, length));
    const n = buf.length ? fs.readSync(fd, buf, 0, buf.length, start) : 0;
    return buf.toString('utf8', 0, n);
  } finally { fs.closeSync(fd); }
}

const headCache = new Map();   // file -> { key, cwd, hasUser, programmatic }

/**
 * The session's cwd, whether it has a user message, and whether Claude Code counts it as
 * programmatic (its list hides those): an `entrypoint` of sdk-cli, sdk-ts or sdk-py, read from
 * the head, else the last one in the tail; or a `sessionKind` of daemon or daemon-worker on the
 * first line that has a parentUuid. Head and tail are 64 KB each; cached until the file changes.
 */
function headFacts(file, size, mtime) {
  const key = size + ':' + mtime;
  const hit = headCache.get(file);
  if (hit && hit.key === key) return hit;
  const bytes = Number(size) || 0;
  let head = '';
  try { head = readSlice(file, 0, Math.min(bytes, HEAD_BYTES)); } catch (_) { /* unreadable: no prompt, no cwd */ }
  let entry = firstValue(head, 'entrypoint');
  if (entry === undefined && bytes > HEAD_BYTES) {
    try { entry = lastValue(readSlice(file, bytes - HEAD_BYTES, HEAD_BYTES), 'entrypoint'); } catch (_) { /* tail unreadable: not programmatic */ }
  }
  const first = head.split('\n').find((l) => l.includes('"parentUuid":')) || head;
  const kind = firstValue(first, 'sessionKind');
  const cwd = firstValue(head, 'cwd');
  const rec = {
    key,
    cwd: cwd === undefined ? null : cwd,
    hasUser: head.indexOf('"type":"user"') !== -1,
    programmatic: PROGRAMMATIC_ENTRYPOINTS.has(entry) || DAEMON_KINDS.has(kind),
  };
  headCache.set(file, rec);
  return rec;
}

/** Every window with a fresh board heartbeat that names its root, with that root's folder keys; lowest window id first. */
function openWindows() {
  const windows = [];
  const seen = new Set();
  for (const { rec } of readHeartbeats()) {
    if (!rec || typeof rec.root !== 'string' || !rec.root) continue;
    if (!(Date.now() - Number(rec.at) < HEARTBEAT_FRESH_MS)) continue;
    if (!hostAlive(rec.pid)) continue;                       // its window closed a moment ago: a host that is gone owns no folder
    const windowId = windowIdForExthost(Number(rec.pid));
    if (!windowId || seen.has(windowId)) continue;
    seen.add(windowId);
    const name = typeof rec.name === 'string' && rec.name && !/^Untitled\b/.test(rec.name) ? rec.name : path.basename(rec.root);
    windows.push({ windowId, exthostPid: Number(rec.pid), label: name, keys: rootFolderKeys(rec.root) });
  }
  return windows.sort((a, b) => a.windowId - b.windowId);
}

/**
 * The open window that lists a past session: the one whose folder keys hold its transcript,
 * wherever the session started (a repository may have moved since). { windowId, exthostPid,
 * label, keys } or null. Only the newest copy counts, so an older one is never opened in its
 * place; copies of one time (a project folder copied with its file times) count alike. Among
 * several windows `preferPid`, the extension host that asks, wins, else the lowest window id.
 */
function windowForTranscript(sessionId, preferPid) {
  const copies = [];
  for (const file of liveTranscripts(sessionId)) {
    try { copies.push({ key: folderKey(path.basename(path.dirname(file))), mtime: fs.statSync(file).mtimeMs }); } catch (_) { /* moved away a moment ago */ }
  }
  const newest = Math.max(...copies.map((c) => c.mtime));
  const keys = new Set(copies.filter((c) => c.mtime === newest).map((c) => c.key));
  const holders = openWindows().filter((w) => w.keys.some((k) => keys.has(k)));
  return holders.find((w) => w.exthostPid === preferPid) || holders[0] || null;
}

/**
 * The sessions of every window with a fresh board heartbeat that names its root, as Claude Code
 * lists them: { ended, archived }. `ended` holds the ones not running and not archived;
 * `archived` the ones archived in Claude Code or on the board, stowed transcripts included: all
 * of them with opts.withArchived, the board's alone with opts.withBoardArchived (the board's
 * Archived list, where its Unarchive works; Claude Code's own archive can be long and is undone there). Programmatic sessions are skipped unless opts.includeProgrammatic
 * (Claude Code shows them when claudeCode.claudeProcessWrapper is set).
 */
function listedSessions(liveIds, claudeIds, boardIds, opts) {
  const withArchived = Boolean(opts && opts.withArchived);
  const withBoardArchived = Boolean(opts && opts.withBoardArchived);
  const includeProgrammatic = Boolean(opts && opts.includeProgrammatic);
  const kept = (opts && opts.kept) || null;                  // readKept(): the sessions that ran in a window
  const liveRuns = kept ? ((opts && opts.liveRuns) || aliveRuns()) : null;
  const windows = openWindows();
  if (!windows.length) return { ended: [], archived: [] };
  const owner = new Map();   // folder key -> window; a folder two windows share goes to the lower id
  for (const w of windows) for (const k of w.keys) if (!owner.has(k)) owner.set(k, w);
  const folders = transcriptsByFolder();
  const best = new Map();   // sessionId -> { f, w, stowed }; one id in two places: the newest file
  for (const [key, w] of owner) {
    for (const [list, stowed] of [[folders.live.get(key), false], [folders.stowed.get(key), true]]) {
      for (const f of list || []) {
        const id = path.basename(f.path, '.jsonl');
        if (!UUID_RE.test(id) || liveIds.has(id)) continue;
        const prev = best.get(id);
        if (!prev || f.mtime > prev.f.mtime) best.set(id, { f, w, stowed });
      }
    }
  }
  const { models } = thresholds();
  const ended = [];
  const archived = [];
  for (const [id, { f, w, stowed }] of best) {
    const onBoard = boardIds.has(id) || stowed;
    const inClaude = claudeIds.has(id);
    const isArchived = onBoard || inClaude;
    if (isArchived && !withArchived && !(withBoardArchived && onBoard)) continue;   // decided before any read
    const head = headFacts(f.path, f.size, f.mtime);
    if (head.programmatic && !includeProgrammatic) continue;
    const facts = transcriptFacts(id, f.path);
    if (!head.hasUser && !facts.title && !facts.customTitle && !facts.lastPrompt) continue;
    // kept: it ran in a window on this folder, and the host lifetime that saw it running is gone (a restart, a closed window)
    const mark = kept && !isArchived ? kept.get(id) : null;
    const row = {
      sessionId: id, status: 'ended', live: false, kept: Boolean(mark && w.keys.includes(mark.root) && !liveRuns.has(mark.run)),
      window: { id: w.windowId, exthostPid: w.exthostPid, label: w.label },
      title: facts.customTitle || facts.title || null, renamedTitle: facts.customTitle || null, generatedTitle: facts.title || null,
      lastPrompt: facts.lastPrompt, cwd: head.cwd || '', transcriptPath: f.path, path: f.path,
      folder: path.basename(path.dirname(f.path)), activityAt: facts.lastMessageAt || f.mtime || null, workingSince: null, lockSlot: null,
      contextTokens: facts.tokens, contextLimits: models[facts.model] || null,
      hasTranscript: true,
      archived: isArchived, archivedBy: onBoard && inClaude ? 'both' : onBoard ? 'board' : inClaude ? 'claude-code' : null,
    };
    (isArchived ? archived : ended).push(row);
  }
  const newestFirst = (a, b) => (b.activityAt || 0) - (a.activityAt || 0);
  ended.sort(newestFirst);
  archived.sort(newestFirst);
  return { ended, archived };
}

let installedCache = { at: 0, ids: null };

/** Ids VS Code lists as installed; a retired id still running until reload is not one. */
function installedExtensionIds() {
  if (Date.now() - installedCache.at < INSTALLED_TTL_MS && installedCache.ids) return installedCache.ids;
  const ids = new Set();
  try {
    const arr = JSON.parse(fs.readFileSync(VSCODE_EXTENSIONS_JSON, 'utf8'));
    for (const e of arr || []) {
      const id = e && e.identifier && e.identifier.id;
      if (id) ids.add(String(id).toLowerCase());
    }
  } catch (_) { /* unreadable: treat every id as installed */ installedCache = { at: Date.now(), ids: null }; return null; }
  installedCache = { at: Date.now(), ids };
  return ids;
}

/** The extension id of the freshest installed board in that window, or null. */
function boardAlive(exthostPid) {
  const prefix = 'board-' + exthostPid + '-';
  const installed = installedExtensionIds();
  let best = null;
  for (const { name, rec } of readHeartbeats()) {
    if (!name.startsWith(prefix)) continue;
    const id = String(rec.id || '');
    if (!EXTENSION_ID_RE.test(id)) continue;
    if (!(Date.now() - Number(rec.at) < HEARTBEAT_FRESH_MS)) continue;   // a missing `at` is never fresh
    if (installed && !installed.has(id.toLowerCase())) continue;
    if (!best || Number(rec.at) > best.at) best = { id, at: Number(rec.at) };
  }
  return best ? best.id : null;
}

/** The version the freshest board in that window reports, or null (boards before 0.11.0 report none). */
function boardVersion(exthostPid) {
  const prefix = 'board-' + exthostPid + '-';
  let best = null;
  for (const { name, rec } of readHeartbeats()) {
    if (!name.startsWith(prefix) || !(Date.now() - Number(rec.at) < HEARTBEAT_FRESH_MS)) continue;
    if (!best || Number(rec.at) > best.at) best = { at: Number(rec.at), version: typeof rec.version === 'string' ? rec.version : null };
  }
  return best ? best.version : null;
}

/** True when version a is at least b (numeric x.y.z). */
function versionAtLeast(a, b) {
  const pa = String(a || '').split('.').map(Number);
  const pb = String(b || '').split('.').map(Number);
  for (let i = 0; i < 3; i++) { const x = pa[i] || 0, y = pb[i] || 0; if (x !== y) return x > y; }
  return true;
}

// ---------------------------------------------------------------------------------------
// Usage limits, from the Claude Code CLI
// ---------------------------------------------------------------------------------------
//
// Claude Code answers a `get_usage` control request on its stream-json protocol with the
// windows its own usage screen shows (five_hour, seven_day, per-model weekly windows, extra
// usage). The board runs a short-lived headless CLI for that one request: no model call, no
// hooks, no MCP servers, no transcript, no registry record. The CLI uses its own login; the
// board never reads credentials. The CLI marks the reply as experimental, so parsing is
// tolerant and a changed shape produces a clear message. Results are cached in DATA_DIR so
// both hosts and every window share one probe. The account the CLI is signed in with comes
// from `claude auth status --json`, run beside the usage request and kept in the same record.

const DATA_DIR = IS_WINDOWS
  ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'SessionBoard')
  : path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'session-board');
const USAGE_FILE = path.join(DATA_DIR, 'usage-cli.json');   // usage.json belonged to the retired status line
const PROBE_SETTINGS_FILE = path.join(DATA_DIR, 'probe-settings.json');
const PROBE_MCP_FILE = path.join(DATA_DIR, 'probe-mcp.json');
const PROBE_SETTINGS = '{"disableAllHooks":true}\n';
const PROBE_MCP = '{"mcpServers":{}}\n';
const USAGE_TIMEOUT_MS = 30000;
const USAGE_MIN_INTERVAL_MS = 15000;
const ACCOUNT_TIMEOUT_MS = 15000;    // `claude auth status --json` answers in well under a second
// Older reply shape: one named object per window. Newer replies also carry a `limits` list,
// which is what Claude Code's own usage panel renders (session, weekly_all, weekly_scoped per
// model); that list wins when present because the named keys stopped covering per-model rows.
const USAGE_WINDOWS = { five_hour: '5h', seven_day: '7d', seven_day_opus: '7d Opus', seven_day_sonnet: '7d Sonnet' };
const LIMIT_KINDS = { session: ['five_hour', '5h'], weekly_all: ['seven_day', '7d'] };
const SHAPE_CHANGED = "Claude Code's usage reply changed; update Session Board";

function ensureDataDir() { fs.mkdirSync(DATA_DIR, { recursive: true }); }

// Shared with steps-service.cjs (both hosts construct it with this same dataDir), so a note
// written through the viewer and pruned here live under the one store.
const notesStore = createNotesStore({ dataDir: DATA_DIR });

// Recycle context: the hook, its requests and their phases. Windows only, as the window mapping is.
const recycle = createRecycle({ dataDir: DATA_DIR, claudeDir: CLAUDE_DIR, supported: IS_WINDOWS });

// ---------------------------------------------------------------------------------------
// Archived sessions: the board's own flag (Claude Code's archive is private to it)
// ---------------------------------------------------------------------------------------

/*
 * One marker file per archived session id under DATA_DIR/archived/, so windows and the
 * browser page never rewrite a shared list, and the transcript moves with the flag so that
 * Claude Code's own session list drops the session too:
 *
 *   ⤓ on a row ──▶ endSession(id, { archive: true }) ──▶ doEndSession ──▶ applyArchive ──▶ stowTranscript
 *                                       ended / gone / unknown ──▶ marker {at} written, ok: true, archived: true
 *                                       marker write fails    ──▶ ok: true, archived: false, archiveError
 *                                       anything else         ──▶ result untouched, archived: false
 *                                       archived              ──▶ projects/<slug>/<id>.jsonl linked to
 *                                                                 DATA_DIR/transcripts/<slug>/<id>.jsonl and
 *                                                                 unlinked (moved: true), or moveError
 *   ⤒, a click or ⧉ ──▶ unarchiveSession ──▶ restoreTranscript (the slug folder names the way back)
 *                                       ──▶ marker unlinked only after the file is back ──▶ { restoredTo }
 *   snapshot() and searchSessions() read the markers and Claude Code's own hidden ids and set
 *   `archived` and `archivedBy` on every row; the page hides archived rows unless they are waiting.
 *
 * The stowed location is the record: a marker is still {at}, so a crash between the two steps
 * of a move leaves one file under two names, and the next stow or restore completes it.
 */
const ARCHIVE_DIR = path.join(DATA_DIR, 'archived');
const ARCHIVE_TRANSCRIPTS_DIR = path.join(DATA_DIR, 'transcripts');   // <slug>/<id>.jsonl, slug as under ~/.claude/projects
const ARCHIVE_OK = new Set(['ended', 'gone', 'unknown']);   // outcomes that mean "not running"

function archiveMarker(sessionId) { return path.join(ARCHIVE_DIR, sessionId + '.json'); }

/**
 * The UUID-named .json files of one marker dir as a Set of ids: existence is the flag, the content
 * is not read. A folder that cannot be read reads as empty, or, with `strict`, as null (a missing
 * folder is still empty): a caller that acts on what changed must not take a failed read for news.
 */
function idSet(dir, strict) {
  let names = [];
  try { names = fs.readdirSync(dir); } catch (e) { return strict && !(e && e.code === 'ENOENT') ? null : new Set(); }
  const ids = new Set();
  for (const name of names) {
    const id = name.endsWith('.json') ? name.slice(0, -5) : null;
    if (id && UUID_RE.test(id)) ids.add(id);
  }
  return ids;
}

/** The archived ids: the UUID-named marker files. Existence is the flag; the content is informational. */
function readArchived() { return idSet(ARCHIVE_DIR); }
/** The archived ids, or null when the folder could not be read. */
function readArchivedStrict() { return idSet(ARCHIVE_DIR, true); }

function archivedIds() { return [...readArchived()]; }

function archiveSession(sessionId) {
  sessionId = String(sessionId || '');
  if (!UUID_RE.test(sessionId)) throw new Error('not a session id');
  fs.mkdirSync(ARCHIVE_DIR, { recursive: true });
  fs.writeFileSync(archiveMarker(sessionId), JSON.stringify({ at: Date.now() }));
  // an archived session holds no place: its lock goes now, so a restore before the next snapshot does not bring it back locked
  try { fs.unlinkSync(lockFile(sessionId)); } catch (_) { /* no lock, or reconcileLocks() drops it with the next snapshot */ }
  // and it is no kept card any more: archiving is how a kept card leaves
  try { fs.unlinkSync(keptFile(sessionId)); } catch (_) { /* no record, or reconcileKept() drops it with the next snapshot */ }
}

function unlinkMarker(sessionId) {
  try { fs.unlinkSync(archiveMarker(sessionId)); } catch (e) { if (!e || e.code !== 'ENOENT') throw e; }
}

/**
 * ⤒: bring the transcript back, then drop the marker. Returns a promise of { restoredTo }
 * (the live path, or null when nothing was stowed). A marker without a stowed file is unlinked
 * before the promise is even handed back, so a caller that does not await still sees it gone.
 * A pending end of the same id (its stow included) is awaited first. A restore that fails keeps
 * the marker so the row stays archived and ⤒ can retry; the error names both paths.
 */
function unarchiveSession(sessionId, fsx) {
  sessionId = String(sessionId || '');
  if (!UUID_RE.test(sessionId)) throw new Error('not a session id');
  const pending = ending.get(sessionId);
  if (!pending && !stowedTranscripts(sessionId).length) {
    unlinkMarker(sessionId);
    return Promise.resolve({ restoredTo: null });
  }
  return (async () => {
    if (pending) { try { await pending; } catch (_) { /* the end reported its own outcome */ } }
    const { restored } = await restoreTranscript(sessionId, fsx);
    unlinkMarker(sessionId);
    return { restoredTo: restored[0] || null };
  })();
}

// The transcript's two homes: projects/<slug>/<id>.jsonl while listed by Claude Code, and
// DATA_DIR/transcripts/<slug>/<id>.jsonl while archived on the board.

/** The roots that hold top-level transcripts, projects first so the live copy wins an index. */
function transcriptRoots() {
  return [PROJECTS_DIR, ARCHIVE_TRANSCRIPTS_DIR].filter((d) => { try { return fs.statSync(d).isDirectory(); } catch (_) { return false; } });
}

/** <root>/<slug>/<id>.jsonl for every slug folder that has one. */
function transcriptsNamed(root, sessionId) {
  let dirs = [];
  try { dirs = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch (_) { return []; }
  const out = [];
  for (const slug of dirs) {
    const file = path.join(root, slug, sessionId + '.jsonl');
    if (fs.existsSync(file)) out.push(file);
  }
  return out;
}

/**
 * True only when a look at the disk right now finds no transcript of this session in either
 * root. The filename index is a minute old at most, which is long enough for a session to
 * start, get a note and end; and a root that cannot be read at this moment (anything but "it
 * does not exist") says nothing about what is in it. Both cases answer false, so notes are
 * never deleted on a stale or failed read.
 */
function transcriptGone(sessionId) {
  for (const root of [PROJECTS_DIR, ARCHIVE_TRANSCRIPTS_DIR]) {
    let dirs;
    try { dirs = fs.readdirSync(root, { withFileTypes: true }); }
    catch (e) { if (e && e.code === 'ENOENT') continue; return false; }
    for (const d of dirs) {
      if (!d.isDirectory()) continue;
      // the same holds one level down: a project folder that cannot be looked into
      // (no access, a drive that answers late) may well hold the transcript
      try { fs.statSync(path.join(root, d.name, sessionId + '.jsonl')); return false; }
      catch (e) { if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) continue; return false; }
    }
  }
  return true;
}

function liveTranscripts(sessionId) { return transcriptsNamed(PROJECTS_DIR, sessionId); }
function stowedTranscripts(sessionId) { return transcriptsNamed(ARCHIVE_TRANSCRIPTS_DIR, sessionId); }

/**
 * Where the transcript of a session is now, or null. The filename index is a list read up to
 * a minute ago, and only the process that moves a transcript reads it anew: another window
 * may have stowed the session or brought it back since. A path of the index that is gone is
 * therefore no answer; the two roots are looked at instead.
 */
function transcriptOf(sessionId) {
  const listed = transcriptIndex().get(sessionId);
  if (listed && fs.existsSync(listed)) return listed;
  return liveTranscripts(sessionId)[0] || stowedTranscripts(sessionId)[0] || null;
}

/** Every registry record as { pid, sessionId }, pid from the file name. */
function registryRecords() {
  let names = [];
  try { names = fs.readdirSync(SESSIONS_DIR); } catch (_) { return []; }
  const out = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const pid = Number(name.slice(0, -5));
    if (!Number.isInteger(pid) || pid <= 0) continue;
    try {
      const rec = JSON.parse(fs.readFileSync(path.join(SESSIONS_DIR, name), 'utf8'));
      if (rec && typeof rec.sessionId === 'string') out.push({ pid, sessionId: rec.sessionId });
    } catch (_) { /* skip unreadable record */ }
  }
  return out;
}

/** Two names of one file (an interrupted move), by device and inode. */
function sameFile(a, b) {
  let sa, sb;
  try { sa = fs.statSync(a); sb = fs.statSync(b); } catch (_) { return false; }
  return Boolean(sa.ino && sb.ino) && sa.ino === sb.ino && sa.dev === sb.dev;
}

const MOVE_RETRIES = 3;
const MOVE_RETRY_MS = 300;

/** Unlink with a few retries for a name a reader still holds; a missing name counts as done. */
async function unlinkWithRetries(file, unlink) {
  for (let i = 0; ; i++) {
    try { await unlink(file); return; } catch (e) {
      if (e && e.code === 'ENOENT') return;
      const busy = e && (e.code === 'EBUSY' || e.code === 'EPERM' || e.code === 'EACCES');
      if (!busy || i >= MOVE_RETRIES) throw e;
      await new Promise((res) => setTimeout(res, MOVE_RETRY_MS));
    }
  }
}

function conflictError(from, to) {
  return Object.assign(new Error('a different file is already at ' + to + '; ' + from + ' stays'), { code: 'conflict' });
}

/**
 * Move a file without ever overwriting: hard-link the new name, then unlink the old one. A
 * new name that already exists is accepted only when it is the same file (an earlier move
 * that stopped between the two steps), otherwise the move is refused with code 'conflict'.
 * No hard links across volumes or on this filesystem: code 'no-hardlink', nothing changed.
 * An old name that cannot be unlinked after the link: the new name is removed again and the
 * error propagates, so the file stays where it was. `fsx.link` / `fsx.unlink` let a test
 * inject failures.
 */
async function linkMove(from, to, fsx) {
  fsx = Object.assign({ link: fs.promises.link, unlink: fs.promises.unlink }, fsx || {});
  await fs.promises.mkdir(path.dirname(to), { recursive: true });
  if (fs.existsSync(to)) {
    if (!sameFile(from, to)) throw conflictError(from, to);
  } else {
    try { await fsx.link(from, to); } catch (e) {
      const code = e && e.code;
      if (code === 'EEXIST') { if (!sameFile(from, to)) throw conflictError(from, to); }
      else if (code === 'EXDEV' || code === 'EPERM' || code === 'ENOTSUP' || code === 'ENOSYS' || code === 'EACCES') {
        throw Object.assign(new Error('hard links are not available from ' + from + ' to ' + to), { code: 'no-hardlink', cause: e });
      } else throw e;
    }
  }
  try { await unlinkWithRetries(from, fsx.unlink); } catch (e) {
    try { await fs.promises.unlink(to); } catch (_) { /* the undo failed too; both names remain, same file */ }   // a name nobody holds yet
    throw e;
  }
  indexCache.at = 0;
}

/**
 * Copy-then-unlink for a restore across volumes: the copy lands on <to>.part (a stale one is
 * removed first) and is renamed into place, so no partial .jsonl is ever visible. Never used
 * for a stow: a file a resumed session may still be writing is not copied.
 */
async function copyMove(from, to) {
  await fs.promises.mkdir(path.dirname(to), { recursive: true });
  const part = to + '.part';
  try { await fs.promises.unlink(part); } catch (_) { /* no stale part */ }
  try { await fs.promises.copyFile(from, part, fs.constants.COPYFILE_EXCL); } catch (e) {
    try { await fs.promises.unlink(part); } catch (_) { /* nothing to clean */ }
    throw e;
  }
  if (fs.existsSync(to)) { try { await fs.promises.unlink(part); } catch (_) { /* leave it */ } throw conflictError(from, to); }
  await fs.promises.rename(part, to);
  try { await unlinkWithRetries(from, fs.promises.unlink); } catch (e) {
    try { await fs.promises.unlink(to); } catch (_) { /* both remain */ }
    throw e;
  }
  indexCache.at = 0;
}

/**
 * Move the archived session's transcript out of Claude Code's project folder. Only a marked
 * session whose file is not being written moves: { moved: true, from, to } or
 * { moved: false[, moveError] } (no transcript at all is not an error). Never throws.
 */
/**
 * ⤓ on an ended row: the board's archive marker (it is what takes the row off the board), then
 * the transcript move ⤓ does after ending a running session. A session running again is refused.
 * { ok: true, moved, moveError? } or { ok: false, code, message }; a second archive is a no-op.
 */
async function archivePast(sessionId) {
  sessionId = String(sessionId || '');
  if (!UUID_RE.test(sessionId)) return { ok: false, code: 'invalid', message: 'not a session id' };
  if (registryRecords().some((r) => r.sessionId === sessionId && pidAlive(r.pid))) {
    return { ok: false, code: 'running', message: 'the session is running; end it first' };
  }
  try { archiveSession(sessionId); } catch (e) { return { ok: false, code: 'failed', message: String((e && e.message) || e) }; }
  const stow = await stowTranscript(sessionId);
  return Object.assign({ ok: true, moved: Boolean(stow && stow.moved) }, stow && stow.moveError ? { moveError: stow.moveError } : {});
}

async function stowTranscript(sessionId, fsx) {
  try {
    const found = liveTranscripts(sessionId);
    if (!found.length) return { moved: false };
    if (found.length > 1) return { moved: false, moveError: 'transcript found in ' + found.length + ' project folders' };
    const from = found[0];
    const to = path.join(ARCHIVE_TRANSCRIPTS_DIR, path.basename(path.dirname(from)), sessionId + '.jsonl');
    const runningPid = () => { const rec = registryRecords().find((r) => r.sessionId === sessionId && pidAlive(r.pid)); return rec ? rec.pid : 0; };
    let pid = runningPid();
    if (pid) return { moved: false, moveError: 'running again under pid ' + pid };
    if (fs.existsSync(to) && !sameFile(from, to)) return { moved: false, moveError: 'archived copy already exists at ' + to };
    if (!readArchived().has(sessionId)) return { moved: false, moveError: 'unarchived before the move' };
    pid = runningPid();                                       // once more right before the link
    if (pid) return { moved: false, moveError: 'running again under pid ' + pid };
    try { await linkMove(from, to, fsx); } catch (e) {
      if (e && e.code === 'no-hardlink') return { moved: false, moveError: 'the archive folder is on another volume; the transcript stays at ' + from };
      return { moved: false, moveError: String((e && e.message) || e) };
    }
    if (!readArchived().has(sessionId)) {                      // another window unarchived while the link was made: undo
      try { await linkMove(to, from, fsx); } catch (e) {
        return { moved: true, from, to, moveError: 'unarchived during the move, and the transcript could not go back: ' + String((e && e.message) || e) };
      }
      return { moved: false, moveError: 'unarchived during the move' };
    }
    return { moved: true, from, to };
  } catch (e) {
    return { moved: false, moveError: String((e && e.message) || e) };
  }
}

/** Bring every stowed <slug>/<id>.jsonl back to projects/<slug>/. { restored: [live paths] }; throws on a conflict. */
async function restoreTranscript(sessionId, fsx) {
  const restored = [];
  for (const file of stowedTranscripts(sessionId)) {
    const to = path.join(PROJECTS_DIR, path.basename(path.dirname(file)), sessionId + '.jsonl');
    try { await linkMove(file, to, fsx); } catch (e) {
      if (e && e.code === 'no-hardlink') await copyMove(file, to); else throw e;
    }
    restored.push(to);
  }
  return { restored };
}

/**
 * Turn an end result into an archive result. Only outcomes that mean the process is not
 * running record the id; a marker write that fails after the kill still reports the end.
 */
function applyArchive(sessionId, result, archive) {
  if (!archive) return result;
  if (!ARCHIVE_OK.has(result.code)) return Object.assign({}, result, { archived: false });
  try {
    archiveSession(sessionId);
    return Object.assign({}, result, { ok: true, archived: true });
  } catch (e) {
    return Object.assign({}, result, { ok: true, archived: false, archiveError: String((e && e.message) || e) });
  }
}

// ---------------------------------------------------------------------------------------
// Claude Code's archive: hiddenSessionIds in VS Code's state database
// ---------------------------------------------------------------------------------------

/*
 * Claude Code archives a session by adding its id to the Memento key `hiddenSessionIds` of its
 * globalState. VS Code keeps that as one JSON blob in the row `Anthropic.claude-code` of table
 * ItemTable in the default profile's globalStorage/state.vscdb, nowhere under ~/.claude. The
 * board reads it read-only with node:sqlite (Node 22.13+; VS Code's extension host has it) and
 * never writes it: the extension holds the blob in memory and rewrites it whole on its next
 * update, so an outside write would vanish. One cached read per change of the file's stat, and
 * a forced read every CLAUDE_ARCHIVE_TTL_MS in case a rewrite kept both mtime and size. A
 * failed read keeps the previous ids, reports `error`, and retries on the next call.
 */
let claudeArchive = { key: null, at: 0, ids: new Set(), error: null, known: false };   // known: one read has succeeded
let sqliteModule;   // undefined until tried, null when this Node has no node:sqlite

function loadSqlite() {
  if (sqliteModule !== undefined) return sqliteModule;
  try { sqliteModule = require('node:sqlite'); } catch (_) { sqliteModule = null; }
  return sqliteModule;
}

function hiddenIdsFromBlob(value) {
  const text = Buffer.isBuffer(value) || value instanceof Uint8Array ? Buffer.from(value).toString('utf8') : String(value);
  const blob = JSON.parse(text);
  const ids = new Set();
  const list = blob && typeof blob === 'object' && Array.isArray(blob.hiddenSessionIds) ? blob.hiddenSessionIds : [];
  for (const id of list) if (typeof id === 'string' && UUID_RE.test(id)) ids.add(id);
  return ids;
}

/**
 * The archived sessions in the open windows' folders, whatever the board's view lists (auto and running
 * leave out the ones Claude Code archived): Claude Code's archive and the board's stowed transcripts,
 * scripted sessions too. A tab of one can still be open, so the tab-close guard compares titles with
 * these. null while Claude Code's archive cannot be read: the guard then keeps the tab. Read only when
 * a tab is about to close; transcript facts are cached.
 */
function claudeArchivedRows(liveIds) {
  const claude = readClaudeArchived();
  if (claude.known === false || claude.error) return null;
  if (!claude.ids.size) return [];
  return listedSessions(liveIds || new Set(), claude.ids, new Set(), { withArchived: true, includeProgrammatic: true }).archived;
}

/** Claude Code's archived ids: { ids: Set, error: string|null, known: boolean }; known is false until one read succeeded. Never throws. */
function readClaudeArchived() {
  const now = Date.now();
  let st;
  try { st = fs.statSync(CLAUDE_CODE_STATE_DB); } catch (_) {
    claudeArchive = { key: null, at: now, ids: new Set(), error: null, known: true };   // no VS Code state here: nothing archived
    return { ids: claudeArchive.ids, error: null, known: true };
  }
  const key = st.mtimeMs + ':' + st.size;
  if (claudeArchive.key === key && now - claudeArchive.at < CLAUDE_ARCHIVE_TTL_MS) return { ids: claudeArchive.ids, error: claudeArchive.error, known: claudeArchive.known };
  const sqlite = loadSqlite();
  if (!sqlite) {
    claudeArchive = { key, at: now, ids: claudeArchive.ids, error: 'node:sqlite unavailable (Node ' + process.versions.node + ')', known: claudeArchive.known };
    return { ids: claudeArchive.ids, error: claudeArchive.error, known: claudeArchive.known };
  }
  let db = null;
  try {
    db = new sqlite.DatabaseSync(CLAUDE_CODE_STATE_DB, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 100');
    const row = db.prepare('SELECT value FROM ItemTable WHERE key IN (?, ?) LIMIT 1').get(CLAUDE_CODE_STATE_KEYS[0], CLAUDE_CODE_STATE_KEYS[1]);
    claudeArchive = { key, at: now, ids: row ? hiddenIdsFromBlob(row.value) : new Set(), error: null, known: true };
  } catch (e) {
    claudeArchive = { key: null, at: now, ids: claudeArchive.ids, error: String((e && e.message) || e), known: claudeArchive.known };   // key null: the next call retries
  } finally {
    if (db) { try { db.close(); } catch (_) { /* already closed */ } }
  }
  return { ids: claudeArchive.ids, error: claudeArchive.error, known: claudeArchive.known };
}

/** The union flag of a row and where it comes from: board, claude-code, both or null. */
function archiveSource(sessionId, boardIds, claudeIds) {
  const board = boardIds.has(sessionId);
  const cc = claudeIds.has(sessionId);
  return { archived: board || cc, archivedBy: board && cc ? 'both' : board ? 'board' : cc ? 'claude-code' : null };
}

// ---------------------------------------------------------------------------------------
// Unseen answers: a turn that ended while the board was watching, not opened since
// ---------------------------------------------------------------------------------------

/*
 * Each process remembers the registry's statusUpdatedAt per session. When an idle row shows
 * a newer statusUpdatedAt than the one last seen (an answer ended, even in a turn shorter
 * than a poll interval), noteAnswer() writes DATA_DIR/unseen/<id>.json with that time. The
 * time comes from the registry, so every window writes the same value and a slow window
 * cannot bring back a flag the user already cleared. Opening the session from the board
 * writes DATA_DIR/seen/<id>.json with the current time. A row is unseen while it is idle and
 * its unseen time is newer than its seen time. A session first observed idle is never
 * flagged (no flood at start-up); a new prompt makes it busy, so the flag only returns with
 * the next answer. Markers older than MARKER_MAX_AGE_MS are dropped on read.
 */
const UNSEEN_DIR = path.join(DATA_DIR, 'unseen');
const SEEN_DIR = path.join(DATA_DIR, 'seen');
const MARKER_MAX_AGE_MS = 14 * 24 * 3600 * 1000;
const observedStatus = new Map();   // sessionId -> { status, statusUpdatedAt } from this process's last snapshot

/**
 * UUID-named JSON markers of one dir as a Map; the ones that hold no record and, with maxAgeMs,
 * the stale ones are removed. A file that cannot be read right now (held by another process, a
 * drive that answers late) is left out and left alone: a failed read says nothing about what the
 * file holds, and a lock or a kept card deleted on such a moment would not come back.
 */
function readMarkers(dir, maxAgeMs) {
  const out = new Map();
  let names = [];
  try { names = fs.readdirSync(dir); } catch (_) { return out; }
  const cutoff = maxAgeMs ? Date.now() - maxAgeMs : 0;
  for (const name of names) {
    const id = name.endsWith('.json') ? name.slice(0, -5) : null;
    if (!id || !UUID_RE.test(id)) continue;
    const file = path.join(dir, name);
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch (_) { continue; }
    let rec = null;
    try { rec = JSON.parse(text); } catch (_) { rec = null; }
    const at = rec && typeof rec === 'object' ? Number(rec.at) : 0;
    if (!at || at < cutoff) { try { fs.unlinkSync(file); } catch (_) { /* leave it */ } continue; }
    out.set(id, rec);
  }
  return out;
}

function writeMarker(dir, sessionId, rec) {
  sessionId = String(sessionId || '');
  if (!UUID_RE.test(sessionId)) throw new Error('not a session id');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, sessionId + '.json'), JSON.stringify(rec));
}

function markUnseen(sessionId, at) { writeMarker(UNSEEN_DIR, sessionId, { at: Number(at) || Date.now() }); }
function markSeen(sessionId) { writeMarker(SEEN_DIR, sessionId, { at: Date.now() }); }
function readUnseen() { return readMarkers(UNSEEN_DIR, MARKER_MAX_AGE_MS); }
function readSeen() { return readMarkers(SEEN_DIR, MARKER_MAX_AGE_MS); }

/**
 * Remember a row's status and, when an answer ended since this process last looked, write
 * the unseen marker. Returns the time written into the marker, 0 when none was written. The
 * snapshot reports that same time, so this process and every window that reads the marker
 * later agree on it (the notifier keys the "done" event on it). The first observation of a
 * session never counts.
 */
function noteAnswer(sessionId, status, statusUpdatedAt) {
  const prev = observedStatus.get(sessionId);
  const at = Number(statusUpdatedAt) || null;
  observedStatus.set(sessionId, { status, statusUpdatedAt: at });
  if (!prev || status !== 'idle') return 0;
  const ended = prev.status !== 'idle' || (at && prev.statusUpdatedAt && at > prev.statusUpdatedAt);
  if (!ended) return 0;
  const when = at || Date.now();
  try { markUnseen(sessionId, when); return when; } catch (_) { return 0; }
}

/** Forget sessions that are no longer listed, so a resumed id starts fresh. */
function forgetStatuses(liveIds) {
  for (const id of [...observedStatus.keys()]) if (!liveIds.has(id)) observedStatus.delete(id);
}

// ---------------------------------------------------------------------------------------
// Muted sessions: silent and uncounted, in place
// ---------------------------------------------------------------------------------------

/*
 * the bell on a row ──▶ muteSession(id) ──▶ DATA_DIR/muted/<id>.json. Existence is the flag, as
 *                 for the archive marker; the content {at} is informational and never parsed, so
 *                 a half-written file seen by another window still counts and is never deleted
 *                 as garbage.
 * the struck bell ──▶ unmuteSession(id) ──▶ the marker is unlinked (a missing one is fine).
 * snapshot() ──▶ readMuted() ──▶ `muted` on every live row. A marker whose session is neither
 *                 live nor has a transcript under either root is unlinked: that session cannot be
 *                 resumed, so its mute has nothing left to silence. No clock: a mute lasts as
 *                 long as `claude --resume` can bring the session back.
 * A muted row stays in its section; the host and the page leave it out of the activity-bar
 * badge, the section badge, the title, the counts strip, the toasts and the notifications.
 *
 * Boards up to 0.10.0 kept the same markers under DATA_DIR/blinded ("Blind"). readMuted() moves
 * each one into muted/ with a single rename, so muted/ is the only folder that holds state. The
 * rename is atomic: a second window racing for the same marker gets ENOENT and writes nothing,
 * so it cannot bring back a mute the user removed in between.
 */
const MUTED_DIR = path.join(DATA_DIR, 'muted');
const LEGACY_BLINDED_DIR = path.join(DATA_DIR, 'blinded');

function migrateBlinded() {
  const ids = idSet(LEGACY_BLINDED_DIR);
  if (!ids.size) return;
  try { fs.mkdirSync(MUTED_DIR, { recursive: true }); } catch (_) { return; }
  for (const id of ids) {
    try { fs.renameSync(path.join(LEGACY_BLINDED_DIR, id + '.json'), path.join(MUTED_DIR, id + '.json')); } catch (_) { /* another window moved it, or it is held: next read */ }
  }
}

function readMuted() { migrateBlinded(); return idSet(MUTED_DIR); }

function muteSession(sessionId) { writeMarker(MUTED_DIR, sessionId, { at: Date.now() }); }

function unmuteSession(sessionId) {
  sessionId = String(sessionId || '');
  if (!UUID_RE.test(sessionId)) throw new Error('not a session id');
  for (const dir of [MUTED_DIR, LEGACY_BLINDED_DIR]) {   // a legacy marker not moved yet would bring the mute back on the next read
    try { fs.unlinkSync(path.join(dir, sessionId + '.json')); } catch (e) { if (!e || e.code !== 'ENOENT') throw e; }
  }
}

/**
 * Drop the markers in `dir` whose sessions are neither live nor resumable (no transcript in
 * the index); `coll` is the Set or Map of their ids and loses them too. The muted store uses
 * it; the lock store has its own reconcile step.
 */
function pruneDead(dir, coll, liveIds, transcripts) {
  for (const id of [...coll.keys()]) {
    if (liveIds.has(id) || transcripts.has(id)) continue;
    try { fs.unlinkSync(path.join(dir, id + '.json')); } catch (_) { /* gone already */ }
    coll.delete(id);
  }
}

// ---------------------------------------------------------------------------------------
// Locks: a card that keeps its place
// ---------------------------------------------------------------------------------------

/*
 * the lock button      ──▶ setLocks({ set: { id: slot } })  or  setLocks({ clear: [id] })
 * a drop, Alt+Up/Down  ──▶ setLocks({ set: { moved: slot }, move: { otherLocked: slot, ... } })
 *                            set   locks an id at a slot, whether or not it held a lock
 *                            move  changes a slot only where a lock exists at write time, so a page
 *                                  with an old snapshot cannot bring back a lock another window cleared
 *                            clear unlocks
 *                          the whole request is checked first, then DATA_DIR/locks/<id>.json = { slot, at },
 *                          each written to a temp file and renamed so no reader meets half a file
 * snapshot() ──▶ readLocks() ──▶ reconcileLocks() ──▶ `lockSlot` on every running and ended row
 *                 (null without a lock). A slot is a place number counted from 0 in the list the
 *                 page shows for the row's window; the page does the placing.
 * A lock belongs to its session, not to a window. It goes when the session is archived: at once
 * on the board (archiveSession), with the next snapshot in Claude Code; and when the session is
 * not running and no transcript is left.
 *
 * A lock knows its container: the record is { slot, at, group }, `group` the id of the group the
 * place counts in, absent for the window section (records written by 0.13.0 have none, and are
 * window-section locks). A request may name `within`, the container all its entries belong to
 * (a group id, or null for the window section): `set` is refused unless the session's group at
 * write time is that container, and `move` and `clear` touch only a lock of that container, so
 * a page with an old snapshot cannot move or remove a lock another window put elsewhere. Without
 * `within` (calls from inside this file and the groups store's clear) there is no such check.
 */
const LOCKS_DIR = path.join(DATA_DIR, 'locks');
const LOCK_MAX_IDS = 500;
const LOCK_MAX_SLOT = 9999;

function lockFile(sessionId) { return path.join(LOCKS_DIR, sessionId + '.json'); }
function readLocks() { return readMarkers(LOCKS_DIR, 0); }

/** The container of a lock record: a group id, or null for the window section. */
function lockGroupOf(rec) { return rec && typeof rec.group === 'string' && UUID_RE.test(rec.group) ? rec.group.toLowerCase() : null; }

/*
 * Groups: the board's own groups of sessions across windows, kept by groups.cjs in
 * DATA_DIR/groups/<id>.json and DATA_DIR/members/<sessionId>.json. It changes locks only through
 * setLocks below. A file it cannot parse is reported once on stderr (the extension host's log).
 */
const groupsStore = createGroupsStore({
  fs,
  dataDir: DATA_DIR,
  writeJsonAtomic,
  setLocks: (req) => setLocks(req),
  checkLocks: (req) => checkLocks(req),
  transcriptGone: (id) => transcriptGone(id),
  log: (line) => { try { process.stderr.write('[session-board] ' + line + '\n'); } catch (_) { /* no log to write to */ } },
});
const GROUPS_DIR = groupsStore.groupsDir;
const MEMBERS_DIR = groupsStore.membersDir;
function setGroups(req) { return groupsStore.setGroups(req); }

/** The slot of a lock record as the page reads it: a whole number from 0, else null (not locked). */
function slotOf(rec) { return rec && Number.isInteger(rec.slot) && rec.slot >= 0 ? rec.slot : null; }

/** What setLocks refuses: an Error with code 'invalid', which the browser server answers with a 400. */
function invalidLock(message) { return Object.assign(new Error(message), { code: 'invalid' }); }

function lockEntries(obj, what) {
  if (obj == null) return [];
  if (typeof obj !== 'object' || Array.isArray(obj)) throw invalidLock(what + ' must be an object of session id to slot');
  return Object.keys(obj).map((id) => {
    if (!UUID_RE.test(id)) throw invalidLock('not a session id');
    const slot = obj[id];
    if (typeof slot !== 'number' || !Number.isInteger(slot) || slot < 0 || slot > LOCK_MAX_SLOT) throw invalidLock('not a slot: ' + (typeof slot === 'number' ? slot : typeof slot));   // never String(slot): a value from a request may not print
    return [id.toLowerCase(), slot];                         // Claude Code's ids are lower case: one spelling per id, so a lock is found under the id its row carries
  });
}

function checkWithin(within) {
  if (within === undefined) return undefined;
  if (within === null) return null;
  if (typeof within !== 'string' || !UUID_RE.test(within)) throw invalidLock('within must be a group id or null');
  return within.toLowerCase();
}

/** The whole lock request checked and nothing written: the first step of setLocks, and what a move of the groups store asks before its first write. */
function checkLocks(req) {
  if (!req || typeof req !== 'object' || Array.isArray(req)) throw invalidLock('locks must be an object with set, move or clear');
  const set = lockEntries(req.set, 'set');
  const move = lockEntries(req.move, 'move');
  const clear = req.clear == null ? [] : req.clear;
  if (!Array.isArray(clear)) throw invalidLock('clear must be a list of session ids');
  if (!clear.every((id) => typeof id === 'string' && UUID_RE.test(id))) throw invalidLock('not a session id');
  const clearIds = clear.map((id) => id.toLowerCase());
  const ids = [...set.map((e) => e[0]), ...move.map((e) => e[0]), ...clearIds];
  if (!ids.length) throw invalidLock('nothing to lock, move or clear');
  if (ids.length > LOCK_MAX_IDS) throw invalidLock('too many ids (' + ids.length + ' over ' + LOCK_MAX_IDS + ')');
  if (new Set(ids).size !== ids.length) throw invalidLock('a session id is named twice');
  return { set, move, clearIds, within: checkWithin(req.within) };
}

/** One lock record as it is on disk: null when there is none; a file that does not parse reads as a window-section lock. */
function readLockRecord(id) {
  let text;
  try { text = fs.readFileSync(lockFile(id), 'utf8'); } catch (e) { if (e && e.code === 'ENOENT') return null; throw e; }
  try { const rec = JSON.parse(text); return rec && typeof rec === 'object' ? rec : {}; } catch (_) { return {}; }
}

/** Lock, move and unlock in one request; nothing is written unless every entry is sound. */
function setLocks(req) {
  const { set, move, clearIds, within } = checkLocks(req);
  if (within !== undefined) {
    // read at write time: a lock planned on a change of group that failed must not land elsewhere
    for (const [id] of set) {
      if (groupsStore.effectiveGroupNow(id) !== within) throw invalidLock('the session is not in that ' + (within ? 'group' : 'window section') + ' any more');
    }
  }
  const at = Date.now();
  // temp file then rename (notes.cjs): no reader meets half a file
  const write = (id, slot, group) => writeJsonAtomic(fs, lockFile(id), group ? { slot, at, group } : { slot, at });
  // the existing lock of an id when it belongs to the request's container (any container without `within`)
  const ownLock = (id) => {
    const rec = readLockRecord(id);
    if (!rec) return null;
    return within === undefined || lockGroupOf(rec) === within ? rec : null;
  };
  let moved = 0;
  let cleared = 0;
  for (const [id, slot] of set) write(id, slot, within === undefined ? null : within);
  for (const [id, slot] of move) {
    const rec = ownLock(id);
    if (rec) { write(id, slot, lockGroupOf(rec)); moved += 1; }
  }
  for (const id of clearIds) {
    if (within !== undefined && !ownLock(id)) continue;
    try { fs.unlinkSync(lockFile(id)); cleared += 1; } catch (e) { if (!e || e.code !== 'ENOENT') throw e; }
  }
  return { set: set.length, moved, cleared };
}

/**
 * Drop the markers of one store (locks, kept records) that no longer have a card to hold: a
 * session archived on the board or in Claude Code (its word counts only when its archive was
 * read: not before the first read, and not while a read fails, when the ids are those of an
 * earlier read and a session unarchived since would lose its marker on them), and a session
 * that is not running and has no transcript in either root. A
 * transcript the file index lists is there (the index is at most a minute old, so a deleted one
 * keeps its marker a minute longer); one the index does not list is looked for on disk, so a
 * session younger than the index keeps its marker. A marker that cannot be removed stays for
 * the next snapshot.
 */
function reconcileMarkers(markers, fileOf, liveIds, boardIds, claude, index) {
  const claudeKnown = Boolean(claude) && claude.known !== false && !claude.error && Boolean(claude.ids);
  for (const id of [...markers.keys()]) {
    const archived = boardIds.has(id) || (claudeKnown && claude.ids.has(id));
    if (!archived && (liveIds.has(id) || (index && index.has(id)) || !transcriptGone(id))) continue;
    try { fs.unlinkSync(fileOf(id)); } catch (_) { /* gone already, or the next snapshot retries */ }
    markers.delete(id);
  }
}

function reconcileLocks(locks, liveIds, boardIds, claude, index) { reconcileMarkers(locks, lockFile, liveIds, boardIds, claude, index); }

/*
 * Kept cards: the sessions that were running in a window when its extension host went away (a
 * restart of VS Code or of its extensions, a closed window) stay on the board as ended cards,
 * also with the switch on "running". One record per session in DATA_DIR/kept/<id>.json =
 * { root, run, at, startedAt } (tmp then rename): `root` is the folder key of the real path of
 * the window's first workspace folder, `run` the host lifetime that saw the session running (a
 * random id per activation, also in that host's heartbeat; a pid cannot name a lifetime, pids
 * come around again), `at` when that lifetime wrote the record, `startedAt` when the session's
 * process started (left out when the CLI gives no start time).
 *
 *   host poll ──▶ tracker.observe(rows, folder)
 *                   running row of this host's window, not archived ──▶ record (once per process and lifetime)
 *                   a row this lifetime saw running, gone for KEPT_GRACE_MS ──▶ record removed
 *                   (it ended while the window lived; the wait covers a host that sees its
 *                    sessions go while it is shutting down itself)
 *   snapshot ──▶ reconcileKept: archived, transcript gone, or running again in a process younger
 *                than the record while the record's lifetime is dead ──▶ record removed
 *            ──▶ listedSessions: an ended row gets kept: true when its record names one of its
 *                window's folder keys and a lifetime that is not alive (aliveRuns). No row is
 *                added and none moved; the page shows the kept ones with "running".
 */
const KEPT_DIR = path.join(DATA_DIR, 'kept');
const KEPT_GRACE_MS = 60000;

function keptFile(sessionId) { return path.join(KEPT_DIR, sessionId + '.json'); }
function readKept() { return readMarkers(KEPT_DIR, 0); }

/**
 * The writer of the kept records for one host lifetime: `run` names the lifetime, `hostPid` its
 * extension host (a row belongs to this window when its window's host is that pid), `clock`
 * replaces Date.now in a test. observe() is called after a poll that is not stale, with the
 * snapshot's running rows and the window's first workspace folder; it returns what it did.
 */
function createKeptTracker(run, hostPid, clock) {
  const now = typeof clock === 'function' ? clock : Date.now;
  const lastRunning = new Map();   // sessionId -> { proc, gone }: the process this lifetime saw running in its window, and when a poll first saw it gone (null while it runs)
  const procOf = (r) => (Number(r.pid) || 0) + '@' + (Number(r.startedAt) || 0);
  return {
    observe(rows, folder) {
      const keys = folder ? rootFolderKeys(folder) : [];
      if (!keys.length) return { written: 0, removed: 0 };   // a window without a folder: nothing ties a card to it
      const root = keys[keys.length - 1];                     // the real path's key: a junction and its target are one folder
      const at = now();
      const kept = readKept();
      let written = 0;
      let removed = 0;
      let failed = null;
      const here = new Set();                                 // the sessions this poll sees running in this window
      for (const r of rows || []) {
        if (!r || !UUID_RE.test(String(r.sessionId)) || r.archived) continue;
        if (r.pid && !pidAlive(Number(r.pid))) continue;      // the rows are from a moment ago and it has ended since: it runs no more
        if (!r.window) {
          // Nothing says where it runs. For the process this lifetime saw in its own window that is a
          // window lookup that failed at this poll: still its card, the wait does not start while it
          // runs on. Another process of the session is a resume elsewhere (a terminal has no window),
          // and the wait goes on.
          const seen = lastRunning.get(r.sessionId);
          if (seen && seen.proc === procOf(r)) { seen.gone = null; here.add(r.sessionId); }
          continue;
        }
        if (Number(r.window.exthostPid) !== Number(hostPid)) continue;
        lastRunning.set(r.sessionId, { proc: procOf(r), gone: null });
        here.add(r.sessionId);
        const m = kept.get(r.sessionId);
        // One write per process and lifetime. A process younger than the record is the session run again
        // (ended and resumed within the wait): the record follows it, or reconcileKept would read the
        // new process as a resume elsewhere once this host is gone.
        if (m && m.run === run && m.root === root && !(Number(r.startedAt) > Number(m.at))) continue;
        const rec = { root, run, at };
        if (Number(r.startedAt) > 0) rec.startedAt = Number(r.startedAt);   // names the process; an older CLI gives no start time
        try { writeJsonAtomic(fs, keptFile(r.sessionId), rec); written += 1; }
        catch (e) { failed = failed || e; }                   // this card is not kept; the others and the clean-up below still are done
      }
      for (const [id, seen] of [...lastRunning]) {
        if (here.has(id)) continue;
        // The wait starts at the first poll that sees it gone, not at the last one that saw it run:
        // polls that failed in between saw nothing, and a session that ended during them (as its
        // window shuts down, say) must not have used its wait up before anyone looked.
        if (seen.gone === null) seen.gone = at;
        if (at - seen.gone < KEPT_GRACE_MS) continue;
        const m = kept.get(id);
        if (!m && fs.existsSync(keptFile(id))) continue;      // there, but not readable at this poll (readMarkers left it out): whose it is shows at the next one
        if (m && m.run === run) {                             // else: another lifetime took the session over, or the record is gone
          try { fs.unlinkSync(keptFile(id)); removed += 1; }
          catch (e) { if (!e || e.code !== 'ENOENT') continue; }   // held by something right now: not forgotten, the next poll tries again
        }
        lastRunning.delete(id);
      }
      if (failed) throw failed;                               // the host says it once (keepCards); nothing else was left undone for it
      return { written, removed };
    },
  };
}

/**
 * reconcileMarkers for the kept records, and one rule of their own: a record goes when its
 * session runs in a process that started after the record was written while the record's
 * lifetime is not alive. That session was resumed where no tracker owns it (a terminal, a window
 * on an older board), so its card is spent and must not come back when the session ends there.
 * A process older than its record is the one the record was written for, still running.
 */
function reconcileKept(kept, rows, liveRuns, liveIds, boardIds, claude, index) {
  reconcileMarkers(kept, keptFile, liveIds, boardIds, claude, index);
  for (const r of rows || []) {
    const m = kept.get(r.sessionId);
    if (!m || liveRuns.has(m.run)) continue;
    if (!(Number(r.startedAt) > Number(m.at))) continue;     // no start time, or the old process
    try { fs.unlinkSync(keptFile(r.sessionId)); } catch (_) { /* gone already; else the next snapshot tries again for as long as the session runs there */ }
    kept.delete(r.sessionId);
  }
}

/**
 * Drop the kept record of a session that was ended on the user's word; `aimedStart` is the start
 * of the process that end was aimed at (the row this board last saw), `since` when the end was
 * asked for. The record of a process started later than the aimed one is left alone: the
 * session ran again, before the end was asked for (this board still showed the old process) or
 * while it was under way, and that record is not this end's to take. The starts decide, not
 * the time of a write: a window that sees the session for the first time during the end writes
 * a record for the very process being ended. Without a start of the aimed process (no row any
 * more, or an older CLI) `since` stands in for it: a process started after the end was asked
 * for is a later one in any case, one started before it may be the one that was ended. A record
 * without a start time goes. A record that cannot be read at this moment stays: nothing says
 * whose it is (readMarkers leaves such a file too). Returns null, or why the record could not be
 * read or removed. Its window's tracker then drops it after its wait, as for a session that
 * ended by itself, so the caller reports the reason and goes on.
 *
 * No lock between windows here either: a record another window writes between this read and
 * the removal goes too. Like every record taken from a session that runs on, its window's
 * tracker finds none at its next poll and writes it again.
 */
function forgetKept(sessionId, aimedStart, since) {
  const file = keptFile(sessionId);
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { return e && e.code === 'ENOENT' ? null : String((e && e.message) || e); }
  let rec = null;
  try { rec = JSON.parse(text); } catch (_) { rec = null; }   // holds no record: it goes
  const aimed = Number(aimedStart) > 0 ? Number(aimedStart) : Number(since);
  if (rec && Number(rec.startedAt) > aimed) return null;
  try { fs.unlinkSync(file); return null; } catch (e) { return e && e.code === 'ENOENT' ? null : String((e && e.message) || e); }
}

/*
 * The header's "auto | running | all" switch, board-wide like the locks, in DATA_DIR/show.json
 * (tmp then rename): auto shows what Claude Code lists (the running sessions and the ended ones
 * that are not archived); running the running ones and the kept cards; all adds the archived. A missing or
 * unreadable file means auto. The file keeps the format boards of 0.11.3 and 0.12.0 read and
 * write: { show, v: 2 } with "open" standing for auto, so a window still on one of them and a
 * window on this version share the switch in both directions. 0.11.2 wrote { show } without a
 * version and had two modes; its "all" is auto.
 */
const SHOW_FILE = path.join(DATA_DIR, 'show.json');
const SHOW_MODES = ['auto', 'running', 'all'];
const SHOW_VERSION = 2;

function readShowMode() {
  try {
    const rec = JSON.parse(fs.readFileSync(SHOW_FILE, 'utf8'));
    if (rec && rec.show === 'running') return 'running';
    return rec && rec.v === SHOW_VERSION && rec.show === 'all' ? 'all' : 'auto';
  } catch (_) { return 'auto'; }
}

function setShowMode(show) {
  if (!SHOW_MODES.includes(show)) throw new Error('unknown show mode: ' + String(show));
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = SHOW_FILE + '.tmp.' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify({ show: show === 'auto' ? 'open' : show, v: SHOW_VERSION, at: Date.now() }));
  fs.renameSync(tmp, SHOW_FILE);
  return show;
}

// ---------------------------------------------------------------------------------------
// Titles: Claude Code's own, suggested by a small model, written where Claude reads them
// ---------------------------------------------------------------------------------------

/*
 * The board keeps no titles of its own. A row's title is Claude Code's: the newest custom-title
 * line in the transcript's tail, else <project dir>/<id>/custom-title.json, else the registry's
 * user-set name, else the generated ai-title (transcriptFacts, snapshot).
 *
 * ✎ ──▶ suggestTitle(id): `claude -p --model haiku` over the recent prompts and the last answer
 *       (a few KB from the transcript tail; hook-free, no tools, no MCP servers, no transcript of
 *       its own) ──▶ a box prefilled with the suggestion ──▶ renameSession(id, title):
 *         a session that is running is refused (`claude-owned`): its CLI writes its own name
 *         after every answer, so only Claude Code's rename (which tells the CLI) sticks; the
 *         host opens Claude's rename box for it instead. Running means: live with a VS Code
 *         window, or live in a terminal with a name the CLI holds (registry nameSource "user").
 *         Otherwise the line {"type":"custom-title","sessionId","customTitle"} is appended to the
 *         transcript, the same line Claude Code's rename appends (a resumed CLI reads it and
 *         writes it on), and the sidecar is written (tmp then rename) for when the line has left
 *         the tail. The line goes first: it is what Claude reads first.
 */
const TITLE_MODEL = 'haiku';
const TITLE_TIMEOUT_MS = 90000;
const TITLE_MAX_CHARS = 80;
const EXCERPT_PROMPTS = 6;
const EXCERPT_PROMPT_CHARS = 300;
const EXCERPT_ANSWER_CHARS = 1500;
const EXCERPT_CHUNK = 1024 * 1024;            // read from the end in steps of this size
const EXCERPT_MAX_BYTES = 16 * 1024 * 1024;   // a transcript with no prompt in its last 16 MB gives nothing
const TITLE_INSTRUCTION = 'Write a title for this coding session: at most eight words, plain text, no quotes, '
  + 'no trailing period, naming what has been done or decided so far rather than the first question. '
  + 'Reply with the title only.\n\n';


/** The text blocks of a transcript message; tool results, thinking and tool calls are skipped. */
function messageText(message) {
  const c = message && message.content;
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return '';
  return c.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
}

function clip(s, n) {
  s = String(s || '').replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1).trim() + '…' : s;
}

/**
 * What the title call sees: the last few prompts and the last answer. The transcript is read
 * from its end in EXCERPT_CHUNK steps until enough prompts are found, because a long run of
 * tool output can push the last prompt megabytes back from the tail. Injected lines (isMeta)
 * and command or system markup (text starting with "<") are skipped. Empty when no prompt
 * turns up within EXCERPT_MAX_BYTES.
 */
function transcriptExcerpt(transcriptPath) {
  let stat;
  try { stat = fs.statSync(transcriptPath); } catch (_) { return ''; }
  if (!stat.isFile() || stat.size === 0) return '';
  const prompts = [];   // newest first
  let answer = '';
  let fd = null;
  try {
    fd = fs.openSync(transcriptPath, 'r');
    let end = stat.size;
    let carry = null;     // bytes before the first newline of the chunk read last: the end of a line that continues further back
    let scanned = 0;
    while (end > 0 && prompts.length < EXCERPT_PROMPTS && scanned < EXCERPT_MAX_BYTES) {
      const start = Math.max(0, end - EXCERPT_CHUNK);
      const buf = Buffer.alloc(end - start);
      const n = fs.readSync(fd, buf, 0, end - start, start);
      scanned += n;
      const combined = carry ? Buffer.concat([buf.subarray(0, n), carry]) : buf.subarray(0, n);
      let body = combined;
      carry = null;
      if (start > 0) {
        const nl = combined.indexOf(10);
        if (nl === -1) { carry = combined; end = start; continue; }   // one line longer than the chunk
        carry = combined.subarray(0, nl);
        body = combined.subarray(nl + 1);
      }
      const lines = body.toString('utf8').split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i];
        if (!line) continue;
        const isUser = line.indexOf('"type":"user"') !== -1;
        if (!isUser && (answer || line.indexOf('"type":"assistant"') === -1)) continue;
        let o;
        try { o = JSON.parse(line); } catch (_) { continue; }
        if (!o || !o.message) continue;
        if (o.type === 'user') {
          if (o.isMeta) continue;
          const t = messageText(o.message).trim();
          if (!t || t[0] === '<') continue;
          prompts.push(t);
          if (prompts.length >= EXCERPT_PROMPTS) break;
        } else if (o.type === 'assistant' && !answer) {
          answer = messageText(o.message).trim();
        }
      }
      end = start;
    }
  } catch (_) {
    return '';
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch (_) { /* ignore */ } }
  }
  if (!prompts.length) return '';
  const parts = prompts.reverse().map((p, i) => 'Prompt ' + (i + 1) + ': ' + clip(p, EXCERPT_PROMPT_CHARS));
  if (answer) parts.push('Last answer: ' + clip(answer, EXCERPT_ANSWER_CHARS));
  return parts.join('\n');
}

/** The model's reply as one clean title line (the last non-empty line, unquoted, no trailing period), or null. */
function cleanTitle(stdout) {
  const lines = String(stdout || '').split('\n').map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return null;
  let t = lines[lines.length - 1].replace(/^["'“”‘’`]+|["'“”‘’`.]+$/g, '').replace(/\s+/g, ' ').trim();
  if (!t) return null;
  if (t.length > TITLE_MAX_CHARS) t = t.slice(0, TITLE_MAX_CHARS - 1).trim() + '…';
  return t;
}

/** Ask a small model for a title; nothing is stored. { ok: true, title } or { ok: false, code, message }. */
async function suggestTitle(sessionId, opts) {
  opts = opts || {};
  sessionId = String(sessionId || '');
  if (!UUID_RE.test(sessionId)) return { ok: false, code: 'invalid', message: 'not a session id' };
  const row = lastSnapshotRows().find((s) => s.sessionId === sessionId) || null;
  let file = (row && row.transcriptPath) || transcriptIndex().get(sessionId) || null;
  if (file && !fs.existsSync(file)) file = liveTranscripts(sessionId)[0] || stowedTranscripts(sessionId)[0] || null;   // moved since the snapshot
  const excerpt = file ? transcriptExcerpt(file) : '';
  if (!excerpt) return { ok: false, code: 'no-transcript', message: 'no prompts in the transcript yet' };
  ensureDataDir();
  ensureFile(PROBE_SETTINGS_FILE, PROBE_SETTINGS);
  ensureFile(PROBE_MCP_FILE, PROBE_MCP);
  const timeoutMs = opts.timeoutMs || TITLE_TIMEOUT_MS;
  const r = await askClaude(['-p', '--model', opts.model || TITLE_MODEL, '--output-format', 'text', '--no-session-persistence',
    '--tools', '', '--settings', PROBE_SETTINGS_FILE, '--disable-slash-commands', '--strict-mcp-config', '--mcp-config', PROBE_MCP_FILE],
  { cwd: DATA_DIR, timeoutMs, input: TITLE_INSTRUCTION + excerpt + '\n', command: opts.command });
  if (r.timedOut) return { ok: false, code: 'timeout', message: lateText(timeoutMs) };
  if (r.code !== 0) return { ok: false, code: 'failed', message: claudeFailure(firstLine(r.stderr) || firstLine(r.stdout) || ('claude exited with ' + r.code), r) };
  const title = cleanTitle(r.stdout);
  if (!title) return { ok: false, code: 'empty', message: 'the model returned no title' };
  return { ok: true, title };
}

/** A title as Claude Code would take it: one line, no control characters, at most TITLE_MAX_CHARS. */
function normalizeTitle(raw) {
  let t = String(raw == null ? '' : raw).replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (t.length > TITLE_MAX_CHARS) t = t.slice(0, TITLE_MAX_CHARS - 1).trim() + '…';
  return t;
}

/**
 * Give a session that is not running a new Claude Code title (see the block above). Resolves
 * { ok: true, title, warning? } or { ok: false, code, message }; codes: invalid, empty,
 * claude-owned, no-transcript, failed.
 */
function renameSession(sessionId, rawTitle) {
  sessionId = String(sessionId || '');
  if (!UUID_RE.test(sessionId)) return { ok: false, code: 'invalid', message: 'not a session id' };
  const title = normalizeTitle(rawTitle);
  if (!title) return { ok: false, code: 'empty', message: 'the title is empty' };
  const row = lastSnapshotRows().find((s) => s.sessionId === sessionId) || null;
  const alive = Boolean(row && pidAlive(row.pid));
  if (alive && (row.window || row.nameSource === 'user')) {
    return { ok: false, code: 'claude-owned', message: 'the session is running; rename it in Claude Code so its CLI keeps the name' };
  }
  let file = (row && row.transcriptPath) || transcriptIndex().get(sessionId) || null;
  if (file && !fs.existsSync(file)) file = null;
  if (!file) file = liveTranscripts(sessionId)[0] || stowedTranscripts(sessionId)[0] || null;
  if (!file) return { ok: false, code: 'no-transcript', message: 'no transcript for this session' };
  try {
    fs.appendFileSync(file, JSON.stringify({ type: 'custom-title', sessionId, customTitle: title }) + '\n');
  } catch (e) {
    return { ok: false, code: 'failed', message: String((e && e.message) || e) };
  }
  factsCache.delete(sessionId);
  try {
    const side = titleSidecar(file, sessionId);
    fs.mkdirSync(path.dirname(side), { recursive: true });
    const tmp = side + '.tmp.' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify({ customTitle: title }));
    fs.renameSync(tmp, side);
  } catch (e) {
    return { ok: true, title, warning: 'the title sidecar was not written: ' + String((e && e.message) || e) };
  }
  return { ok: true, title };
}

/** Write a probe config file when missing or different. */
function ensureFile(file, content) {
  let cur = null;
  try { cur = fs.readFileSync(file, 'utf8'); } catch (_) { /* missing */ }
  if (cur !== content) fs.writeFileSync(file, content);
}

function firstLine(s) { return String(s || '').trim().split('\n')[0].trim(); }

function toEpochMs(v) {
  if (v == null) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? (v > 1e12 ? v : v * 1000) : null;
  const t = Date.parse(String(v));
  return Number.isFinite(t) ? t : null;
}

function slug(s) { return String(s).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, ''); }

function usageWindow(label, pct, resetsAt) {
  return { label, usedPct: pct, resetsAt, expired: Boolean(resetsAt && resetsAt <= Date.now()) };
}

/** Windows from the `limits` list: key, label and order follow the list. Empty when unusable. */
function windowsFromLimits(limits) {
  const windows = {};
  if (!Array.isArray(limits)) return windows;
  for (const l of limits) {
    if (!l || typeof l !== 'object') continue;
    const pct = Number(l.percent != null ? l.percent : l.utilization);
    if (!Number.isFinite(pct)) continue;
    const kind = String(l.kind || '');
    let key, label;
    if (LIMIT_KINDS[kind]) {
      [key, label] = LIMIT_KINDS[kind];
    } else {
      const scope = l.scope && typeof l.scope === 'object' ? l.scope : null;
      const name = scope && ((scope.model && scope.model.display_name) || scope.surface);
      const weekly = kind.indexOf('weekly') === 0 || String(l.group || '') === 'weekly';
      if (name) { key = (weekly ? 'seven_day_' : kind + '_') + slug(name); label = (weekly ? '7d ' : kind.replace(/_/g, ' ') + ' ') + String(name); }
      else if (kind) { key = slug(kind); label = kind.replace(/_/g, ' '); }
      else continue;
    }
    if (windows[key]) continue;
    windows[key] = usageWindow(label, pct, toEpochMs(l.resets_at));
  }
  return windows;
}

/** Windows from the named objects of the older reply shape (`utilization` or `used_percentage`). */
function windowsFromNamed(rl) {
  const windows = {};
  for (const k of Object.keys(USAGE_WINDOWS)) {
    const w = rl[k];
    if (!w || typeof w !== 'object') continue;
    const pct = Number(w.utilization != null ? w.utilization : w.used_percentage);
    if (!Number.isFinite(pct)) continue;
    windows[k] = usageWindow(USAGE_WINDOWS[k], pct, toEpochMs(w.resets_at));
  }
  return windows;
}

/**
 * Map the CLI's get_usage reply to the board's shape. Tolerant: the `limits` list when it
 * parses, else the named windows; `resets_at` as ISO text or epoch seconds; anything else in
 * `rate_limits` ignored. `available` false means the CLI reports no plan limits (API key, not
 * logged in, no plan). Each window carries its display `label`.
 */
function parseUsageResponse(res) {
  if (!res || typeof res !== 'object') return { error: 'empty usage reply' };
  const out = {
    subscriptionType: res.subscription_type == null ? null : String(res.subscription_type),
    available: res.rate_limits_available === true,
    windows: null,
    extraUsage: null,
  };
  if (!out.available) return out;
  const rl = res.rate_limits;
  if (!rl || typeof rl !== 'object') return Object.assign(out, { error: SHAPE_CHANGED });
  let windows = windowsFromLimits(rl.limits);
  if (!Object.keys(windows).length) windows = windowsFromNamed(rl);
  if (!Object.keys(windows).length) return Object.assign(out, { error: SHAPE_CHANGED });
  out.windows = windows;
  const x = rl.extra_usage;
  if (x && typeof x === 'object' && x.is_enabled === true) {
    const pct = Number(x.utilization);
    out.extraUsage = {
      usedPct: Number.isFinite(pct) ? pct : null,
      usedCredits: x.used_credits == null ? null : Number(x.used_credits),
      monthlyLimit: x.monthly_limit == null ? null : Number(x.monthly_limit),
      currency: x.currency == null ? null : String(x.currency),
    };
  }
  return out;
}

/** The control_response for our request id among the CLI's stdout lines, or null. */
function findControlResponse(stdout, requestId) {
  for (const line of String(stdout || '').split('\n')) {
    if (line.indexOf('"control_response"') === -1) continue;
    try {
      const o = JSON.parse(line);
      if (o && o.type === 'control_response' && o.response && o.response.request_id === requestId) return o.response;
    } catch (_) { /* not our line */ }
  }
  return null;
}

/** Kill a process and everything under it (with `shell` the direct child is cmd.exe). */
function killTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve();
  if (IS_WINDOWS) return run('taskkill', ['/PID', String(pid), '/T', '/F'], { timeout: 10000 }).then(() => undefined);
  try { process.kill(pid, 'SIGKILL'); } catch (_) { /* gone */ }
  return Promise.resolve();
}

function readUsageFile() {
  try {
    const j = JSON.parse(fs.readFileSync(USAGE_FILE, 'utf8'));
    return j && typeof j === 'object' ? j : null;
  } catch (_) { return null; }
}

let usageMemory = null;    // this process's last record; newer than the file after a cache failure
let usageInFlight = null;
let usageLastDone = 0;
let usageAsked = null;     // the binary this process asked first for its last usage reply

function lastUsageRecord() {
  const file = readUsageFile();
  if (usageMemory && (!file || Number(usageMemory.at || 0) >= Number(file.at || 0))) return usageMemory;
  return file;
}

async function probeUsage(opts) {
  ensureDataDir();
  ensureFile(PROBE_SETTINGS_FILE, PROBE_SETTINGS);
  ensureFile(PROBE_MCP_FILE, PROBE_MCP);
  const requestId = 'sb-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  const request = JSON.stringify({ type: 'control_request', request_id: requestId, request: { subtype: 'get_usage', skip_behaviors: true } });
  const timeoutMs = opts.timeoutMs || USAGE_TIMEOUT_MS;
  const r = await askClaude(['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--no-session-persistence',
    '--settings', PROBE_SETTINGS_FILE, '--disable-slash-commands', '--strict-mcp-config', '--mcp-config', PROBE_MCP_FILE],
  { cwd: DATA_DIR, timeoutMs, input: request + '\n', requestId, command: opts.command });
  if (r.timedOut) return { error: lateText(timeoutMs) };
  const reply = findControlResponse(r.stdout, requestId);
  if (reply && reply.subtype === 'success') return parseUsageResponse(reply.response);
  if (reply) return { error: claudeFailure(String(reply.error || 'get_usage rejected'), r) };
  if (r.code !== 0) return { error: claudeFailure(firstLine(r.stderr) || ('claude exited with ' + r.code), r) };
  return { error: 'no usage reply from claude' };
}

/**
 * Map the CLI's `auth status --json` output to the board's account shape. The JSON object is
 * taken from the first `{` to the last `}`, so a notice line before it does not matter.
 * Tolerant: `loggedIn` or an `email` is enough; everything else is a string or null.
 */
function parseAuthStatus(stdout) {
  const s = String(stdout || '');
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  let o = null;
  if (a !== -1 && b > a) { try { o = JSON.parse(s.slice(a, b + 1)); } catch (_) { o = null; } }
  if (!o || typeof o !== 'object') return { error: 'auth status reply not understood' };
  const str = (v) => (v == null || v === '' ? null : String(v));
  const email = str(o.email);
  if (typeof o.loggedIn !== 'boolean' && !email) return { error: 'auth status reply not understood' };
  return {
    loggedIn: typeof o.loggedIn === 'boolean' ? o.loggedIn : Boolean(email),
    authMethod: str(o.authMethod),
    apiProvider: str(o.apiProvider),
    email,
    orgName: str(o.orgName),
    subscriptionType: str(o.subscriptionType),
  };
}

/** `claude auth status --json`: the account the CLI is signed in with, or { error }. */
async function probeAccount(opts) {
  ensureDataDir();
  const timeoutMs = opts.accountTimeoutMs || ACCOUNT_TIMEOUT_MS;
  const r = await askClaude(['auth', 'status', '--json'], { cwd: DATA_DIR, timeoutMs, command: opts.command, reads: (s) => !parseAuthStatus(s).error });
  if (r.timedOut) return { error: lateText(timeoutMs) };
  const account = parseAuthStatus(r.stdout);        // signed out, it prints its answer and ends with 1
  if (account.error && r.code !== 0) return { error: claudeFailure(firstLine(r.stderr) || firstLine(r.stdout) || ('claude exited with ' + r.code), r) };
  return account;
}

/**
 * Ask the CLI for the usage windows and cache the result. At most one probe per process
 * at a time, and none within `minIntervalMs` of the previous completion (the cached state
 * comes back with `throttled: true`). A failed probe keeps the last good windows and
 * carries the failure as `error`, so the strip shows numbers with a warning, not nothing.
 * The account probe runs beside it: a failure keeps the last known account and is carried as
 * `accountError`, never as a usage error.
 * Options: `timeoutMs`, `accountTimeoutMs`, `minIntervalMs`, `command` (tests point it at a shim).
 */
function fetchUsage(opts) {
  opts = opts || {};
  if (usageInFlight) return usageInFlight;
  const minInterval = opts.minIntervalMs != null ? opts.minIntervalMs : USAGE_MIN_INTERVAL_MS;
  if (usageLastDone && Date.now() - usageLastDone < minInterval) {
    return Promise.resolve(Object.assign({ throttled: true }, usageState()));
  }
  usageInFlight = (async () => {
    const at = Date.now();
    const first = claudeCommand();
    const asError = (e) => ({ error: String((e && e.message) || e) });
    const [result, account] = await Promise.all([probeUsage(opts).catch(asError), probeAccount(opts).catch(asError)]);
    const prev = lastUsageRecord();
    let rec;
    if (result.error && prev && prev.windows) {
      rec = { at: prev.at, subscriptionType: prev.subscriptionType, available: true, windows: prev.windows, extraUsage: prev.extraUsage || null, error: result.error, errorAt: at };
    } else {
      rec = { at, subscriptionType: result.subscriptionType || null, available: result.available === true, windows: result.windows || null, extraUsage: result.extraUsage || null, error: result.error || null, errorAt: result.error ? at : null };
    }
    rec.account = account.error ? ((prev && prev.account) || null) : account;
    rec.accountError = account.error || null;
    usageAsked = first;
    try {
      ensureDataDir();
      const tmp = USAGE_FILE + '.tmp.' + process.pid;
      fs.writeFileSync(tmp, JSON.stringify(rec));
      fs.renameSync(tmp, USAGE_FILE);
    } catch (e) {
      rec.cacheError = String((e && e.message) || e);
    }
    usageMemory = rec;
    return usageState();
  })().finally(() => { usageInFlight = null; usageLastDone = Date.now(); });
  return usageInFlight;
}

/**
 * What the board shows. `state`: loading (no probe yet), ok (windows; `error` set when the
 * latest probe failed and these are the last good numbers), no-limits (the CLI reports no
 * plan limits), error (no numbers at all). `windows.*.resetsAt` is epoch ms. `account` is the
 * CLI's signed-in account (null when never probed) and `accountError` its last probe failure;
 * neither affects `state`.
 */
function usageState() {
  const rec = lastUsageRecord();
  const out = { state: 'loading', at: null, ageSeconds: null, subscriptionType: null, available: null, windows: null, extraUsage: null, error: null, errorAt: null, cacheError: null, account: null, accountError: null, file: USAGE_FILE, dataDir: DATA_DIR };
  if (!rec) return out;
  out.at = Number(rec.at) || null;
  out.ageSeconds = out.at ? Math.max(0, Math.round((Date.now() - out.at) / 1000)) : null;
  out.subscriptionType = rec.subscriptionType || null;
  out.available = rec.available === true;
  out.error = rec.error ? String(rec.error) : null;
  out.errorAt = Number(rec.errorAt) || null;
  out.cacheError = rec.cacheError ? String(rec.cacheError) : null;
  out.account = rec.account && typeof rec.account === 'object' ? rec.account : null;
  out.accountError = rec.accountError ? String(rec.accountError) : null;
  const windows = {};
  for (const k of Object.keys(rec.windows || {})) {
    const w = rec.windows[k];
    if (!w || typeof w !== 'object') continue;
    const resetsAt = Number(w.resetsAt) || null;
    windows[k] = {
      label: w.label ? String(w.label) : (USAGE_WINDOWS[k] || k),
      usedPct: Number.isFinite(Number(w.usedPct)) ? Number(w.usedPct) : null,
      resetsAt,
      expired: Boolean(resetsAt && resetsAt <= Date.now()),
    };
  }
  if (Object.keys(windows).length) {
    out.windows = windows;
    out.extraUsage = rec.extraUsage || null;
    out.state = 'ok';
  } else if (out.error) {
    out.state = 'error';
  } else {
    out.state = out.available ? 'error' : 'no-limits';
    if (out.state === 'error') out.error = SHAPE_CHANGED;
  }
  return out;
}

/**
 * Probe when nothing is cached or the newest record is older than `maxAgeMs`; else null. A stored
 * error counts as fresh only once this process has asked the binary it would ask now: the cause may
 * be gone since the last start, or with another Claude Code.
 */
function refreshUsageIfStale(maxAgeMs) {
  const rec = lastUsageRecord();
  if (rec && rec.error && usageAsked !== claudeCommand()) return fetchUsage();
  const last = rec ? Math.max(Number(rec.at) || 0, Number(rec.errorAt) || 0) : 0;
  if (last && Date.now() - last < (maxAgeMs || 300000)) return null;
  return fetchUsage();
}

function safeUsage() {
  try { return usageState(); } catch (_) { return null; }
}

/**
 * The vscode:// URI that opens a session in its window: through the board running there when
 * `viaBoard` names one (it routes by windowId and marks the session seen), else through Claude
 * Code. Null for unchecked input.
 */
function openUri(sessionId, windowId, viaBoard, route) {
  if (!UUID_RE.test(String(sessionId)) || !Number.isInteger(windowId)) return null;
  const authority = typeof viaBoard === 'string' && EXTENSION_ID_RE.test(viaBoard) ? viaBoard : 'anthropic.claude-code';
  const r = route === 'rename' && authority !== 'anthropic.claude-code' ? 'rename' : 'open';   // /rename is the board's own route
  return 'vscode://' + authority + '/' + r + '?session=' + sessionId + '&windowId=' + windowId;
}

/** openUri for a live session's process, or null when no VS Code window owns it. */
async function openUriForPid(sessionId, pid) {
  const win = await windowForPid(Number(pid));
  return win ? openUri(sessionId, win.windowId, boardAlive(win.exthostPid)) : null;
}

/**
 * vscode://<board>/steer?session=<id>&note=<claimId>, for the one-shot hand-over to a session
 * owned by another window: always through the board running there (Claude Code itself has no
 * /steer route), and only when that board is 0.12.0 or newer (the version that reads a claim at
 * all); null otherwise, so the caller falls back to clipboard plus the existing open. The text
 * itself never rides in the URL, only the claim id, written separately by writeSteerClaim.
 */
function steerUri(sessionId, windowId, viaBoard, claimId) {
  if (!UUID_RE.test(String(sessionId)) || !Number.isInteger(windowId)) return null;
  if (!STEER_CLAIM_ID_RE.test(String(claimId || ''))) return null;
  if (!(typeof viaBoard === 'string' && EXTENSION_ID_RE.test(viaBoard))) return null;
  return 'vscode://' + viaBoard + '/steer?session=' + sessionId + '&windowId=' + windowId + '&note=' + claimId;
}

/** `code --open-url <target>`, shared by every vscode:// hand-over below. */
function openUrlViaCode(target) {
  return new Promise((resolve, reject) => {
    // shell: true is required to run code.cmd; the quotes keep cmd.exe from reading `&`.
    execFile('code', ['--open-url', '"' + target + '"'], {
      env: strippedEnv(), timeout: 15000, windowsHide: true, shell: true,
    }, (err) => (err ? reject(err) : resolve(target)));
  });
}

/** Bring the session's VS Code window forward on that session. */
function focusSession(sessionId, windowId, opts) {
  const target = openUri(sessionId, windowId, opts && opts.viaBoard, opts && opts.route);
  if (!target) return Promise.reject(new Error('refusing to build a URI from unchecked input'));
  return openUrlViaCode(target);
}

/** Opens the owning window's /steer route with a fresh claim already written for it. */
function steerToWindow(sessionId, windowId, viaBoard, claimId) {
  const target = steerUri(sessionId, windowId, viaBoard, claimId);
  if (!target) return Promise.reject(new Error('refusing to build a URI from unchecked input'));
  return openUrlViaCode(target);
}

// ---------------------------------------------------------------------------------------
// Windows notifications: one window claims each event, PowerShell shows the toast
// ---------------------------------------------------------------------------------------

/*
 * notifier (one per window) ──▶ claimNotice(id, kind, at) ──▶ exclusive create of
 *     DATA_DIR/notices/<id>.<kind>.<at>; the window that creates it shows the toast, the others
 *     get EEXIST and stay quiet. releaseNotice() unlinks a claim whose toast failed, so the
 *     retry can take it again. Claims a day old are removed on the next claim.
 * showSystemToast(items) ──▶ one powershell.exe (Windows PowerShell 5.1, which has the WinRT
 *     projection) per batch. The toast XML is built and escaped here, then base64-encoded; the
 *     script holds only that base64 inside a single-quoted literal, so no session text is ever
 *     PowerShell source. A click runs the toast's `launch` URI (activationType protocol), the
 *     same vscode:// URI focusSession uses. SB_TOAST_LOG makes it write {script, xml} to a file
 *     instead of spawning (tests).
 */
const NOTICES_DIR = path.join(DATA_DIR, 'notices');
const NOTICE_KEEP_MS = 24 * 3600 * 1000;
const NOTICE_KINDS = ['waiting', 'done'];
const POWERSHELL_AUMID = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe';

function noticeFile(sessionId, kind, at) {
  sessionId = String(sessionId || '');
  if (!UUID_RE.test(sessionId)) throw new Error('not a session id');
  if (!NOTICE_KINDS.includes(kind)) throw new Error('unknown notice kind');
  const n = Number(at);
  if (!Number.isFinite(n) || n <= 0) throw new Error('a notice needs a time');
  return path.join(NOTICES_DIR, sessionId + '.' + kind + '.' + Math.round(n));
}

function pruneNotices() {
  let names = [];
  try { names = fs.readdirSync(NOTICES_DIR); } catch (_) { return; }
  const cutoff = Date.now() - NOTICE_KEEP_MS;
  for (const name of names) {
    const file = path.join(NOTICES_DIR, name);
    try { if (fs.statSync(file).mtimeMs < cutoff) fs.unlinkSync(file); } catch (_) { /* gone or held: next time */ }
  }
}

/** True when this process now owns the event; false when another window claimed it first. */
function claimNotice(sessionId, kind, at) {
  const file = noticeFile(sessionId, kind, at);
  fs.mkdirSync(NOTICES_DIR, { recursive: true });
  pruneNotices();
  try { fs.writeFileSync(file, String(process.pid), { flag: 'wx' }); return true; } catch (e) {
    if (e && e.code === 'EEXIST') return false;
    throw e;
  }
}

function releaseNotice(sessionId, kind, at) {
  try { fs.unlinkSync(noticeFile(sessionId, kind, at)); } catch (_) { /* already gone */ }
}

/*
 * The one-shot /steer claim. A sending window that does not own the target session writes
 * the hand-over text here (never into the URL, which another process could log or replay) and
 * opens a vscode://<board>/steer?session=<id>&note=<claimId> URI the owning window routes to;
 * that window reads the claim, acts on it only when it is younger than STEER_CLAIM_MAX_AGE_MS,
 * then deletes it before acting, so a reopened or logged URI finds nothing the second time. A
 * claim is keyed by its own random id, not the session id (two windows could steer the same
 * session, or send and resend before the first claim is read), under DATA_DIR/steers/.
 */
const STEERS_DIR = path.join(DATA_DIR, 'steers');
const STEER_CLAIM_ID_RE = /^[0-9a-f]{32}$/;
const STEER_CLAIM_MAX_AGE_MS = 30 * 1000;
const STEER_CLAIM_STALE_MS = 60 * 1000;   // swept on write, same as a notice's own day-old sweep

function steerClaimFile(claimId) {
  if (!STEER_CLAIM_ID_RE.test(String(claimId || ''))) throw new Error('not a claim id');
  return path.join(STEERS_DIR, claimId + '.json');
}

/** Removes claims older than STEER_CLAIM_STALE_MS, so a long-idle window leaves nothing behind. */
function pruneSteerClaims() {
  let names = [];
  try { names = fs.readdirSync(STEERS_DIR); } catch (_) { return; }
  const cutoff = Date.now() - STEER_CLAIM_STALE_MS;
  for (const name of names) {
    const file = path.join(STEERS_DIR, name);
    try { if (fs.statSync(file).mtimeMs < cutoff) fs.unlinkSync(file); } catch (_) { /* gone or held: next time */ }
  }
}

/** Writes the claim and returns its id; the id (never the text) is what travels in the URL. */
function writeSteerClaim(text) {
  fs.mkdirSync(STEERS_DIR, { recursive: true });
  pruneSteerClaims();
  const claimId = crypto.randomBytes(16).toString('hex');
  const tmp = steerClaimFile(claimId) + '.tmp-' + process.pid + '-' + Date.now();
  fs.writeFileSync(tmp, JSON.stringify({ text: String(text || ''), at: Date.now() }));
  fs.renameSync(tmp, steerClaimFile(claimId));
  return claimId;
}

/**
 * Reads and deletes the claim in one step (a get-and-delete, not a peek): a malformed id, a
 * missing file, or a claim at or past STEER_CLAIM_MAX_AGE_MS all answer null, and the file is
 * removed either way so a stale claim never lingers for a later, wrongly-timed read. A caller
 * never takes the hand-over text from anywhere but this return value.
 */
function takeSteerClaim(claimId) {
  let file;
  try { file = steerClaimFile(claimId); } catch (_) { return null; }
  // Taken by renaming it: of two takers of one claim only one rename succeeds, so the text
  // reaches one of them however their reads fall. A name left behind is swept with the claims.
  const mine = file + '.taken-' + process.pid + '-' + crypto.randomBytes(4).toString('hex');
  try { fs.renameSync(file, mine); } catch (_) { return null; }
  let rec = null;
  try { rec = JSON.parse(fs.readFileSync(mine, 'utf8')); } catch (_) { rec = null; }
  try { fs.unlinkSync(mine); } catch (_) { /* already gone */ }
  if (!rec || typeof rec !== 'object' || typeof rec.text !== 'string') return null;
  const age = Date.now() - (Number(rec.at) || 0);
  if (!(age >= 0 && age < STEER_CLAIM_MAX_AGE_MS)) return null;
  return rec.text;
}

/*
 * The answer to a claim. The window that took a claim writes whether the text reached its chat
 * box (its Claude Code may be too old, or only the plain open may have worked); the sender
 * waits for that answer before it calls a note sent. Same folder and id as the claim, read once
 * and removed, and swept with the claims.
 */
const STEER_ACK_WAIT_MS = 8000;

function steerAckFile(claimId) {
  if (!STEER_CLAIM_ID_RE.test(String(claimId || ''))) throw new Error('not a claim id');
  return path.join(STEERS_DIR, claimId + '.ack');
}

function writeSteerAck(claimId, ok) {
  let file;
  try { file = steerAckFile(claimId); } catch (_) { return; }
  try {
    fs.mkdirSync(STEERS_DIR, { recursive: true });
    const tmp = file + '.tmp-' + process.pid + '-' + Date.now();
    fs.writeFileSync(tmp, JSON.stringify({ ok: Boolean(ok), at: Date.now() }));
    fs.renameSync(tmp, file);
  } catch (_) { /* the sender then reports the hand-over as not confirmed */ }
}

/** `{ ok }` once the window that took the claim has answered; null when it has not within
    `timeoutMs` (STEER_ACK_WAIT_MS when left out). The answer is removed as it is read. */
async function waitSteerAck(claimId, timeoutMs) {
  let file;
  try { file = steerAckFile(claimId); } catch (_) { return null; }
  const until = Date.now() + (timeoutMs === undefined ? STEER_ACK_WAIT_MS : timeoutMs);
  for (;;) {
    let rec = null;
    try { rec = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { rec = null; }
    if (rec && typeof rec === 'object') {
      try { fs.unlinkSync(file); } catch (_) { /* gone already */ }
      return { ok: rec.ok === true };
    }
    if (Date.now() >= until) return null;
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Escapes a value for use inside a double-quoted HTML attribute: what both hosts put into
    the meta tags of the pages they serve (the board token, a session id). */
function escapeAttr(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function xmlEscape(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

/** The toast XML for one item: {title, body, launch}; launch (a vscode:// URI) is optional. */
function toastXml(item) {
  const launch = item && item.launch ? ' activationType="protocol" launch="' + xmlEscape(item.launch) + '"' : '';
  return '<toast' + launch + '><visual><binding template="ToastGeneric"><text>' + xmlEscape(item && item.title)
    + '</text>' + (item && item.body ? '<text>' + xmlEscape(item.body) + '</text>' : '') + '</binding></visual></toast>';
}

/** The PowerShell script that shows every XML in `xmls`; only base64 and constants appear in it. */
function toastScript(xmls) {
  const lines = [
    "$ErrorActionPreference = 'Stop'",
    '[void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]',
    '[void][Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]',
    "$n = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('" + POWERSHELL_AUMID + "')",
  ];
  for (const xml of xmls) {
    const b64 = Buffer.from(xml, 'utf8').toString('base64');   // [A-Za-z0-9+/=] only: safe inside '...'
    lines.push("$x = New-Object Windows.Data.Xml.Dom.XmlDocument; $x.LoadXml([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('" + b64 + "'))); $n.Show([Windows.UI.Notifications.ToastNotification]::new($x))");
  }
  return lines.join('\n');
}

/** Show the toasts of one batch; resolves when PowerShell exits cleanly, rejects otherwise. */
function showSystemToast(items) {
  const xmls = (items || []).map(toastXml);
  if (!xmls.length) return Promise.resolve();
  const script = toastScript(xmls);
  if (process.env.SB_TOAST_LOG) {
    fs.appendFileSync(process.env.SB_TOAST_LOG, JSON.stringify({ script, xml: xmls }) + '\n');
    return process.env.SB_TOAST_FAIL ? Promise.reject(new Error(process.env.SB_TOAST_FAIL)) : Promise.resolve();
  }
  if (!IS_WINDOWS) return Promise.reject(new Error('Windows notifications need Windows'));
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded], {
      env: strippedEnv(), timeout: 15000, windowsHide: true,
    }, (err, _out, errOut) => {
      if (!err) return resolve();
      // -EncodedCommand reports errors as CLIXML on stderr; keep the error strings only
      const parts = [...String(errOut || '').matchAll(/<S S="Error">([\s\S]*?)<\/S>/g)].map((m) => m[1].replace(/_x000D__x000A_/g, ' ').trim());
      const detail = parts.join(' ').replace(/\s+/g, ' ').trim().slice(0, 300);
      reject(new Error(detail || (err && err.message) || 'powershell failed'));
    });
  });
}

// ---------------------------------------------------------------------------------------
// Snapshot of live sessions
// ---------------------------------------------------------------------------------------

function validRow(r) {
  return r && typeof r === 'object'
    && typeof r.sessionId === 'string' && r.sessionId.length > 0
    && Number.isInteger(Number(r.pid)) && Number(r.pid) > 0
    && typeof r.status === 'string';
}

function isJson(s) { try { JSON.parse(s); return true; } catch (_) { return false; } }

async function fetchAgents(timeoutMs) {
  const r = await askClaude(['agents', '--json'], { timeoutMs, reads: isJson });
  if (r.timedOut) throw new Error('claude agents --json failed: ' + lateText(timeoutMs));
  if (r.code !== 0) throw new Error(claudeFailure('claude agents --json failed: ' + (firstLine(r.stderr) || 'claude exited with ' + r.code), r));
  let parsed;
  try { parsed = JSON.parse(r.stdout); } catch (e) { throw new Error('claude agents --json returned no JSON'); }
  if (!Array.isArray(parsed) || !parsed.every(validRow)) throw new Error("Claude Code's session output changed; update Session Board");
  return parsed;
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e && e.code === 'EPERM'; }
}

let lastGood = null;      // last rows from the CLI, survives a failed poll
let lastSnapshot = null;  // last enriched snapshot, used by search for the live union

function lastGoodRows() { return (lastGood && lastGood.rows) || []; }
function lastSnapshotRows() { return (lastSnapshot && lastSnapshot.sessions) || []; }

async function snapshot(opts) {
  const includeProgrammatic = Boolean(opts && opts.includeProgrammatic);   // the host reads Claude Code's setting
  const { limits, models } = thresholds();
  let rows;
  let stale = false;
  let error = null;
  try {
    rows = await fetchAgents((opts && opts.agentsTimeoutMs) || AGENTS_TIMEOUT_MS);
  } catch (e) {
    if (!lastGood) {
      return { at: Date.now(), stale: true, error: String(e.message || e), limits, platform: process.platform, sessions: [], groups: [], usage: safeUsage() };
    }
    rows = lastGood.rows;
    stale = true;
    error = String(e.message || e);
  }
  rows = rows.filter((r) => pidAlive(Number(r.pid)));   // a killed session may leave a registry row briefly

  const index = transcriptIndex();
  const times = registryTimes();
  const archived = readArchived();
  const claude = readClaudeArchived();
  const unseen = readUnseen();
  const seen = readSeen();
  const muted = readMuted();
  const locks = readLocks();
  const showMode = readShowMode();
  const now = Date.now();
  const liveIds = new Set(rows.map((r) => r.sessionId));
  forgetStatuses(liveIds);
  pruneDead(MUTED_DIR, muted, liveIds, index);
  reconcileLocks(locks, liveIds, archived, claude, index);
  const grouping = groupsStore.snapshotGroups(liveIds, index);
  const kept = readKept();
  const liveRuns = aliveRuns();
  reconcileKept(kept, rows, liveRuns, liveIds, archived, claude, index);
  notesStore.pruneDead(liveIds, index, transcriptGone);
  recycle.sweep(stale ? null : rows, now);   // the rows of an earlier poll say nothing about who is idle now

  const windows = new Map();
  for (const r of rows) {
    const w = await windowForPid(Number(r.pid));
    if (w) windows.set(r.sessionId, w);
  }
  const labelVotes = new Map();
  for (const r of rows) {
    const w = windows.get(r.sessionId);
    if (!w || !r.cwd) continue;
    const base = String(r.cwd).split(/[\\/]/).filter(Boolean).pop() || r.cwd;
    const votes = labelVotes.get(w.windowId) || new Map();
    votes.set(base, (votes.get(base) || 0) + 1);
    labelVotes.set(w.windowId, votes);
  }
  const windowLabel = new Map();
  for (const [win, votes] of labelVotes) windowLabel.set(win, [...votes.entries()].sort((a, b) => b[1] - a[1])[0][0]);
  // A board running in that window names it after its workspace; an unsaved multi-root window
  // reports "Untitled (Workspace)", which says nothing, so the folder vote stays for it.
  const hostNames = heartbeatNames();
  const labelOf = (w) => {
    const name = hostNames.get(w.exthostPid);
    return name && !/^Untitled\b/.test(name) ? name : (windowLabel.get(w.windowId) || null);
  };

  const sessions = rows.map((r) => {
    const file = index.get(r.sessionId) || null;
    const facts = transcriptFacts(r.sessionId, file);
    const t = times.get(r.sessionId) || {};
    const changedAt = t.statusUpdatedAt || null;
    const w = windows.get(r.sessionId) || null;
    const tokens = facts.tokens;
    // Claude Code's name (custom-title line or sidecar, else the registry's user-set name) beats the generated title
    const renamed = facts.customTitle || (t.nameSource === 'user' && r.name ? String(r.name) : null) || null;
    const answeredAt = noteAnswer(r.sessionId, r.status, changedAt);
    const u = answeredAt ? { at: answeredAt } : (unseen.get(r.sessionId) || null);
    const sn = seen.get(r.sessionId) || null;
    const isUnseen = r.status === 'idle' && Boolean(u) && (!sn || Number(u.at) > Number(sn.at));
    return {
      sessionId: r.sessionId,
      pid: Number(r.pid),
      window: w ? { id: w.windowId, exthostPid: w.exthostPid, label: labelOf(w) } : null,
      name: r.name || String(r.sessionId).slice(0, 8),
      nameSource: t.nameSource || null,
      title: renamed || facts.title,
      generatedTitle: facts.title,
      renamedTitle: renamed,
      lastPrompt: facts.lastPrompt,
      cwd: r.cwd || '',
      transcriptPath: file,
      kind: r.kind || 'interactive',
      status: r.status,
      waitingFor: r.waitingFor || null,
      startedAt: r.startedAt || null,
      statusUpdatedAt: changedAt,
      activityAt: facts.lastMessageAt || facts.mtime || changedAt || Number(r.startedAt) || null,   // the last message, as Claude Code orders its list
      workingSince: r.status === 'busy' ? changedAt : null,   // the moment it turned busy; working rows sit on top
      contextTokens: tokens,
      contextLimits: models[facts.model] || null,   // the marks of its model, where they differ from the board's `limits`
      hasTranscript: Boolean(file),
      needsAttention: r.status === 'waiting',
      ...archiveSource(r.sessionId, archived, claude.ids),
      unseen: isUnseen,
      unseenAt: isUnseen ? Number(u.at) : null,   // the finished answer's time, the same in every window
      muted: muted.has(r.sessionId),
      lockSlot: slotOf(locks.get(r.sessionId)),
      lockGroup: lockGroupOf(locks.get(r.sessionId)),   // the container the slot counts in; the page counts it only there
      groupId: grouping.groupOf(r.sessionId),
    };
  });
  for (const s of sessions) s.recycle = recycle.rowState(s, now);   // { blocked, phase, reason }, null where the platform has no Recycle context

  if (!stale) lastGood = { rows, at: now };
  // Until Claude Code's archive has been read once, every session it archived would look ended: list none.
  const listed = claude.known === false ? { ended: [], archived: [] }
    : listedSessions(liveIds, claude.ids, archived, { withArchived: showMode === 'all', withBoardArchived: true, includeProgrammatic, kept, liveRuns });
  for (const row of listed.ended) {
    row.lockSlot = slotOf(locks.get(row.sessionId));
    row.lockGroup = lockGroupOf(locks.get(row.sessionId));
    row.groupId = grouping.groupOf(row.sessionId);
  }
  for (const row of listed.archived) row.groupId = grouping.groupOf(row.sessionId);   // an archived session keeps its group
  lastSnapshot = {
    at: now, stale, error, limits, platform: process.platform, sessions,
    ended: listed.ended, archivedEnded: listed.archived,
    groups: grouping.groups,
    order: { show: showMode }, usage: safeUsage(), claudeArchiveError: claude.error, recycle: recycle.state(),
  };
  return lastSnapshot;
}

// ---------------------------------------------------------------------------------------
// Ending a session
// ---------------------------------------------------------------------------------------

/**
 * Process identity for the kill guard: name and creation time as a FILETIME, matching the
 * registry record's `procStart` (same clock, same units) or `startedAt` (epoch ms).
 */
async function processIdentity(pid) {
  const r = await runPowerShell(
    '$p = Get-CimInstance Win32_Process -Filter "ProcessId=' + Number(pid) + '"; ' +
    'if ($p) { @{ name = $p.Name; ft = [string]$p.CreationDate.ToFileTimeUtc(); ppid = $p.ParentProcessId } | ConvertTo-Json -Compress }',
    15000);
  if (r.code !== 0 || !r.stdout.trim()) return null;
  try {
    const o = JSON.parse(r.stdout);
    return o && o.name ? { name: String(o.name), fileTime: String(o.ft || ''), ppid: Number(o.ppid) } : null;
  } catch (_) { return null; }
}

function identityMatches(rec, ident) {
  if (!ident || String(ident.name).toLowerCase() !== 'claude.exe') return false;
  const FIVE_S_TICKS = 50000000n;                  // 100 ns ticks
  if (rec.procStart && ident.fileTime && /^\d+$/.test(String(rec.procStart)) && /^\d+$/.test(ident.fileTime)) {
    const a = BigInt(String(rec.procStart));
    const b = BigInt(ident.fileTime);
    return (a > b ? a - b : b - a) <= FIVE_S_TICKS;
  }
  if (rec.startedAt && ident.fileTime && /^\d+$/.test(ident.fileTime)) {
    const epochMs = Number((BigInt(ident.fileTime) - 116444736000000000n) / 10000n);
    return Math.abs(epochMs - Number(rec.startedAt)) <= 5000;
  }
  return false;                                    // no timestamp to compare: refuse
}

const ending = new Map(); // sessionId -> promise of the whole end (the stow included), one attempt at a time

async function endSession(sessionId, opts) {
  sessionId = String(sessionId || '');
  const archive = Boolean(opts && opts.archive);
  if (!UUID_RE.test(sessionId)) return applyArchive(sessionId, { ok: false, code: 'invalid', message: 'Not a session id.' }, archive);
  if (ending.has(sessionId)) return applyArchive(sessionId, { ok: false, code: 'pending', message: 'Already ending this session.' }, archive);
  const p = (async () => {
    const began = Date.now();
    const row = lastGoodRows().find((r) => r.sessionId === sessionId);   // the process this end is aimed at, as this board last saw it
    const ended = await doEndSession(sessionId, row, Boolean(opts && opts.force));
    // Ended on the user's word: no card to keep, whatever its window does next. Its window's
    // tracker would drop the record only after its wait, and a window closed before that
    // would bring the card back.
    const keptError = ARCHIVE_OK.has(ended.code) ? forgetKept(sessionId, row && row.startedAt, began) : null;
    const result = applyArchive(sessionId, ended, archive);
    if (keptError) result.keptError = keptError;             // the end stands; the host says what was left behind
    if (result.archived) Object.assign(result, await stowTranscript(sessionId));
    return result;
  })();
  ending.set(sessionId, p);
  try { return await p; } finally { ending.delete(sessionId); }
}

async function doEndSession(sessionId, row, force) {
  if (!IS_WINDOWS) return { ok: false, code: 'unsupported', message: 'Ending sessions is Windows-only in this version.' };
  if (!row) return { ok: false, code: 'unknown', message: 'Unknown session.' };
  const pid = Number(row.pid);
  if (!Number.isInteger(pid) || pid <= 0) return { ok: false, code: 'invalid', message: 'Bad pid.' };

  // `gone` is only ever said about a pid that is not running: a missing record or a failed
  // inspection of a live pid is refused, so an archive never hides a running session.
  const rec = readRegistry(pid);
  if (!rec) {
    if (pidAlive(pid)) return { ok: false, code: 'mismatch', message: 'No registry record for running pid ' + pid + '; refusing.' };
    return { ok: false, code: 'gone', message: 'No registry record and pid ' + pid + ' is not running; the session has ended.' };
  }
  if (rec.sessionId !== sessionId) return { ok: false, code: 'mismatch', message: 'Registry names a different session for this pid; refusing.' };

  const status = String(rec.status || '');
  if ((status === 'busy' || status === 'waiting') && !force) {
    return { ok: false, code: 'needs-force', status, message: 'Session is ' + status + '.' };
  }

  // A background job (`claude --bg`) belongs to `claude daemon`, which runs it under a pty
  // host and respawns a killed process; it is stopped through the CLI instead.
  if (row.kind === 'background' && row.id) return stopBackgroundJob(String(row.id), pid);

  const ident = await processIdentity(pid);
  if (!ident) {
    if (pidAlive(pid)) return { ok: false, code: 'failed', message: 'Could not inspect pid ' + pid + '; refusing.' };
    return { ok: false, code: 'gone', message: 'Pid ' + pid + ' no longer exists.' };
  }
  if (!identityMatches(rec, ident)) {
    return { ok: false, code: 'mismatch', message: 'Pid ' + pid + ' is not the claude.exe this record describes; refusing.' };
  }

  const r = await run('taskkill', ['/PID', String(pid), '/T', '/F'], { timeout: 10000 });
  if (r.timedOut) return { ok: false, code: 'timeout', message: 'taskkill did not finish in 10 s.' };
  if (r.code === 128 || /not found/i.test(r.stderr)) return { ok: false, code: 'gone', message: 'Process already gone.' };
  if (/denied/i.test(r.stderr)) return { ok: false, code: 'denied', message: 'Access denied ending pid ' + pid + '.' };
  if (r.code !== 0) return { ok: false, code: 'failed', message: (r.stderr || r.stdout).trim().split('\n')[0] || ('taskkill exit ' + r.code) };

  for (let i = 0; i < 30 && pidAlive(pid); i++) await new Promise((res) => setTimeout(res, 100));
  if (pidAlive(pid)) return { ok: false, code: 'partial', message: 'taskkill returned but pid ' + pid + ' is still alive.' };
  parentByPid.delete(pid);
  return { ok: true, code: 'ended', pid };
}

const JOB_ID_RE = /^[A-Za-z0-9-]{1,64}$/;   // the shell path concatenates arguments unquoted

/** `claude stop <job>` for a background job, then wait for its process to go. */
async function stopBackgroundJob(jobId, pid) {
  if (!JOB_ID_RE.test(jobId)) return { ok: false, code: 'invalid', message: 'Bad background job id.' };
  const r = await askClaude(['stop', jobId], { timeoutMs: 20000 });
  if (r.timedOut) return { ok: false, code: 'timeout', message: 'claude stop did not finish in 20 s.' };
  if (r.code !== 0) {
    const line = (r.stderr || r.stdout).trim().split('\n')[0];
    if (/no (job|session) matching/i.test(line) && !pidAlive(pid)) return { ok: false, code: 'gone', message: 'The background job is already gone.' };
    return { ok: false, code: 'failed', message: claudeFailure(line || ('claude stop exit ' + r.code), r) };
  }
  for (let i = 0; i < 50 && pidAlive(pid); i++) await new Promise((res) => setTimeout(res, 100));
  if (pidAlive(pid)) return { ok: false, code: 'partial', message: 'claude stop returned but pid ' + pid + ' is still alive.' };
  parentByPid.delete(pid);
  return { ok: true, code: 'ended', pid, via: 'claude stop' };
}

// ---------------------------------------------------------------------------------------
// Search across all sessions (ripgrep does all transcript reading)
// ---------------------------------------------------------------------------------------

let rgState = { probed: false, path: null, version: null, error: null };

/** VS Code install roots (`.../resources/app`) to look for a bundled ripgrep in. */
function vscodeAppRoots(appRoot) {
  const roots = [];
  if (appRoot) roots.push(appRoot);
  const bases = [];
  if (IS_WINDOWS) {
    const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    for (const name of ['Microsoft VS Code', 'Microsoft VS Code Insiders']) {
      bases.push(path.join(local, 'Programs', name));
      if (process.env.ProgramFiles) bases.push(path.join(process.env.ProgramFiles, name));
    }
  } else if (process.platform === 'darwin') {
    bases.push('/Applications/Visual Studio Code.app/Contents/Resources');
  } else {
    bases.push('/usr/share/code', '/usr/lib/code', '/opt/visual-studio-code');
  }
  for (const base of bases) {
    const direct = path.join(base, 'resources', 'app');
    if (fs.existsSync(direct)) roots.push(direct);
    let subs = [];
    try { subs = fs.readdirSync(base, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch (_) { continue; }
    for (const sub of subs) {                    // 1.138 keeps the app under a hashed folder
      const nested = path.join(base, sub, 'resources', 'app');
      if (fs.existsSync(nested)) roots.push(nested);
    }
  }
  return [...new Set(roots)];
}

function rgCandidates(appRoot) {
  const exe = IS_WINDOWS ? 'rg.exe' : 'rg';
  const plat = process.platform + '-' + process.arch;
  const list = ['rg'];
  for (const root of vscodeAppRoots(appRoot)) {
    list.push(path.join(root, 'node_modules.asar.unpacked', '@vscode', 'ripgrep-universal', 'bin', plat, exe));
    list.push(path.join(root, 'node_modules.asar.unpacked', '@vscode', 'ripgrep', 'bin', exe));
    list.push(path.join(root, 'node_modules', '@vscode', 'ripgrep', 'bin', exe));
  }
  return list;
}

/** Once per process: find a ripgrep that actually runs. */
async function rgProbe(appRoot) {
  if (rgState.probed) return rgState;
  for (const cand of rgCandidates(appRoot)) {
    if (cand !== 'rg' && !fs.existsSync(cand)) continue;
    const r = await run(cand, ['--version'], { timeout: 10000 });
    if (r.code === 0 && /ripgrep/i.test(r.stdout)) {
      rgState = { probed: true, path: cand, version: r.stdout.split('\n')[0].trim(), error: null };
      return rgState;
    }
    rgState.error = (r.stderr || '').trim().split('\n')[0] || ('exit ' + r.code);
  }
  rgState.probed = true;
  return rgState;
}

const RG_BASE = ['--no-ignore', '--hidden', '--max-depth', '2', '--glob', '*.jsonl', '--no-messages'];

/** Split `path:match` from `rg -H -N -o` where the path may contain drive-letter colons. */
function splitPathMatch(line, marker) {
  const idx = line.indexOf(':' + marker);
  if (idx <= 0) return null;
  return { file: line.slice(0, idx), match: line.slice(idx + 1) };
}

const searchIndex = { rows: new Map(), signature: '' }; // path -> { sessionId, cwd, title, mtime, size }

/**
 * Index of every top-level transcript: file sweep for existence and freshness, then three
 * ripgrep passes over whole files for the newest `aiTitle`, the newest `customTitle` and
 * the first `cwd`. No head
 * or tail reads, nothing synchronous beyond readdir/stat; skipped when nothing changed.
 */
async function sessionIndex(ctx) {
  const files = listTranscripts();
  const signature = files.map((f) => f.path + '|' + f.size + '|' + f.mtime).sort().join('\n');
  if (signature === searchIndex.signature && searchIndex.rows.size) return searchIndex.rows;

  const rows = new Map();
  for (const f of files) {
    const prev = searchIndex.rows.get(f.path);
    rows.set(f.path, {
      path: f.path, sessionId: path.basename(f.path, '.jsonl'), size: f.size, mtime: f.mtime,
      cwd: prev ? prev.cwd : null, title: prev ? prev.title : null,
    });
  }
  const rg = await rgProbe(ctx && ctx.appRoot);
  if (rg.path) {
    // Patterns are constants, never user input; `-o` keeps output to the match, so a
    // multi-MB first line costs nothing.
    const titles = await run(rg.path, [...RG_BASE, '-H', '-N', '-o', '--no-heading',
      '-e', '"aiTitle":"(?:[^"\\\\]|\\\\.)*"', ...transcriptRoots()],
    { timeout: 30000, maxBuffer: 64 * 1024 * 1024, signal: ctx && ctx.signal, onChild: ctx && ctx.track });
    for (const line of titles.stdout.split('\n')) {
      const pm = splitPathMatch(line, '"aiTitle":"');
      if (!pm) continue;
      const row = rows.get(path.normalize(pm.file));
      if (!row) continue;
      try { row.title = JSON.parse('{' + pm.match + '}').aiTitle || row.title; } catch (_) { /* keep previous */ }
    }
    // /rename names (custom-title lines) win over generated titles; newest per file wins.
    const customs = await run(rg.path, [...RG_BASE, '-H', '-N', '-o', '--no-heading',
      '-e', '"customTitle":"(?:[^"\\\\]|\\\\.)*"', ...transcriptRoots()],
    { timeout: 30000, maxBuffer: 64 * 1024 * 1024, signal: ctx && ctx.signal, onChild: ctx && ctx.track });
    for (const line of customs.stdout.split('\n')) {
      const pm = splitPathMatch(line, '"customTitle":"');
      if (!pm) continue;
      const row = rows.get(path.normalize(pm.file));
      if (!row) continue;
      try { row.title = JSON.parse('{' + pm.match + '}').customTitle || row.title; } catch (_) { /* keep previous */ }
    }
    const cwds = await run(rg.path, [...RG_BASE, '-H', '-N', '-o', '--no-heading', '-m', '1',
      '-e', '"cwd":"(?:[^"\\\\]|\\\\.)*"', ...transcriptRoots()],
    { timeout: 30000, maxBuffer: 64 * 1024 * 1024, signal: ctx && ctx.signal, onChild: ctx && ctx.track });
    for (const line of cwds.stdout.split('\n')) {
      const pm = splitPathMatch(line, '"cwd":"');
      if (!pm) continue;
      const row = rows.get(path.normalize(pm.file));
      if (!row || row.cwd) continue;
      try { row.cwd = JSON.parse('{' + pm.match + '}').cwd || row.cwd; } catch (_) { /* keep */ }
    }
  }
  searchIndex.rows = rows;
  searchIndex.signature = signature;
  return rows;
}

/** Escape a query the way it would appear inside a JSON string, so quotes and newlines match. */
function jsonEscaped(q) {
  const s = JSON.stringify(q);
  return s.slice(1, -1);
}

/** ±70 chars around a byte offset in a line, using bytes so multibyte text stays aligned. */
function sliceAround(lineText, byteStart, byteEnd) {
  const buf = Buffer.from(lineText, 'utf8');
  const a = Math.max(0, byteStart - 70);
  const b = Math.min(buf.length, byteEnd + 70);
  return (a > 0 ? '…' : '') + buf.subarray(a, b).toString('utf8').replace(/\s+/g, ' ') + (b < buf.length ? '…' : '');
}

/** Prefer the decoded conversation text when the match sits inside message.content. */
function snippetFromLine(lineText, sub, query) {
  if (lineText.length <= 4 * 1024 * 1024) {
    try {
      const o = JSON.parse(lineText);
      const c = o && o.message && o.message.content;
      const texts = typeof c === 'string' ? [c] : Array.isArray(c) ? c.map((b) => (b && typeof b.text === 'string' ? b.text : '')) : [];
      const q = query.toLowerCase();
      for (const t of texts) {
        const i = t.toLowerCase().indexOf(q);
        if (i !== -1) {
          const a = Math.max(0, i - 70);
          const b = Math.min(t.length, i + query.length + 70);
          return (a > 0 ? '…' : '') + t.slice(a, b).replace(/\s+/g, ' ') + (b < t.length ? '…' : '');
        }
      }
    } catch (_) { /* not JSON or no text field: fall back to raw */ }
  }
  return sliceAround(lineText, sub.start, sub.end);
}

const searchRuns = new Map(); // requestId -> { children: Set, aborted }

function cancelSearch(requestId) {
  const runState = searchRuns.get(requestId);
  if (!runState) return;
  runState.aborted = true;
  for (const child of runState.children) { try { child.kill(); } catch (_) { /* gone */ } }
}

/**
 * Title pass over the index plus the live snapshot; optional content pass with ripgrep.
 * Returns { requestId, query, content, total, shown, partial, skipped, rgAvailable, rows }.
 */
/** "f8005c0d" from "Session f8005c0d", the way Claude Code shows an id; any other query unchanged. */
function idQuery(q) {
  const m = /^\s*session\s+([0-9a-f][0-9a-f-]{3,35})\s*$/i.exec(String(q || ''));
  return m ? m[1] : String(q || '');
}

async function searchSessions(query, opts) {
  opts = opts || {};
  const requestId = String(opts.requestId || Date.now());
  const q = idQuery(String(query || '')).trim().slice(0, 200);
  const runState = { children: new Set(), aborted: false };
  searchRuns.set(requestId, runState);
  const track = (child) => { runState.children.add(child); child.on('exit', () => runState.children.delete(child)); };
  if (opts.signal) opts.signal.addEventListener('abort', () => cancelSearch(requestId), { once: true });
  const ctx = { signal: opts.signal, track, appRoot: opts.appRoot };
  const started = Date.now();
  const budgetLeft = () => Math.max(1000, 30000 - (Date.now() - started));

  try {
    const rg = await rgProbe(opts.appRoot);
    const base = { requestId, query: q, content: Boolean(opts.content), total: 0, shown: 0, partial: false, skipped: 0, rgAvailable: Boolean(rg.path), rgError: rg.error, rows: [] };
    if (!q) return base;

    const index = await sessionIndex(ctx);
    if (runState.aborted) return Object.assign(base, { cancelled: true });
    const live = new Map(lastSnapshotRows().map((s) => [s.sessionId, s]));
    const ql = q.toLowerCase();
    const has = (v) => typeof v === 'string' && v.toLowerCase().indexOf(ql) !== -1;

    const hits = new Map(); // sessionId -> row (one transcript per session, wherever it sits)
    const addRow = (row, source) => {
      const key = row.sessionId;
      const prev = hits.get(key);
      if (prev) {
        prev.source = prev.source === source ? source : 'both';
        if (row.path && (!prev.path || !fs.existsSync(prev.path))) prev.path = row.path;   // the live row's path may predate a move
        return prev;
      }
      hits.set(key, Object.assign({ source }, row));
      return hits.get(key);
    };

    for (const s of live.values()) {
      if (has(s.title) || has(s.lastPrompt) || has(s.name) || has(s.cwd) || has(s.sessionId)) {
        addRow({ sessionId: s.sessionId, path: s.transcriptPath, cwd: s.cwd, title: s.title || s.lastPrompt || null, mtime: Date.now() }, 'title');
      }
    }
    for (const row of index.values()) {
      if (has(row.title) || has(row.cwd) || has(row.sessionId)) addRow(row, 'title');
    }

    if (opts.content && rg.path) {
      const listed = await run(rg.path, [...RG_BASE, '-i', '-l', '-F', '-e', q, '-e', jsonEscaped(q), ...transcriptRoots()],
        { timeout: budgetLeft(), maxBuffer: 64 * 1024 * 1024, signal: opts.signal, onChild: track });
      if (runState.aborted) return Object.assign(base, { cancelled: true });
      if (listed.code === 2 || listed.timedOut) { base.partial = true; base.partialReason = listed.timedOut ? 'content search timed out' : (listed.stderr.trim().split('\n')[0] || 'ripgrep reported errors'); }
      for (const line of listed.stdout.split('\n')) {
        const p = path.normalize(line.trim());
        if (!p) continue;
        const row = index.get(p);
        if (row) addRow(row, 'content'); else base.skipped++;
      }
    } else if (opts.content && !rg.path) {
      base.partial = true;
      base.partialReason = 'ripgrep not found; content search unavailable';
    }

    const archivedSet = readArchived();
    const claudeSet = readClaudeArchived().ids;
    const all = [...hits.values()].map((row) => {
      const s = live.get(row.sessionId);
      return Object.assign(row, {
        live: Boolean(s), status: s ? s.status : 'past', pid: s ? s.pid : null, window: s ? s.window : null,
      }, archiveSource(row.sessionId, archivedSet, claudeSet), {
        name: s ? s.name : null, folder: row.cwd ? String(row.cwd).split(/[\\/]/).filter(Boolean).pop() : null,
        activityAt: row.mtime || null, workingSince: s ? s.workingSince : null, snippets: [],
      });
    });
    all.sort((a, b) => (a.live === b.live ? (b.mtime || 0) - (a.mtime || 0) : a.live ? -1 : 1));
    base.total = all.length;
    const shown = all.slice(0, 50);
    base.shown = shown.length;
    // The rows that are shown carry the time the board orders by, so a session reads the same here
    // and in its section: the last message (a running row has it, a past one is read from its tail),
    // else the file time. The hits are ranked by file time: reading every tail would cost a read per hit.
    for (const row of shown) {
      const s = live.get(row.sessionId);
      row.activityAt = (s && s.activityAt) || (row.path ? transcriptFacts(row.sessionId, row.path).lastMessageAt : null) || row.mtime || null;
    }

    // Snippets for the first 20 displayed rows that came from the content pass, 4 at a time.
    if (opts.content && rg.path) {
      const targets = shown.filter((r) => r.path && r.source !== 'title').slice(0, 20);
      for (let i = 0; i < targets.length && !runState.aborted; i += 4) {
        await Promise.all(targets.slice(i, i + 4).map(async (row) => {
          const r = await run(rg.path, ['--json', '-i', '-F', '-m', '2', '-e', q, '-e', jsonEscaped(q), row.path],
            { timeout: budgetLeft(), maxBuffer: 64 * 1024 * 1024, signal: opts.signal, onChild: track });
          if (r.code === 2) base.partial = true;
          for (const line of r.stdout.split('\n')) {
            if (!line || line.indexOf('"type":"match"') === -1) continue;
            try {
              const ev = JSON.parse(line);
              const text = ev.data && ev.data.lines && ev.data.lines.text;
              const sub = ev.data && ev.data.submatches && ev.data.submatches[0];
              if (typeof text === 'string' && sub) row.snippets.push(snippetFromLine(text, sub, q));
            } catch (_) { /* skip malformed event */ }
            if (row.snippets.length >= 2) break;
          }
        }));
      }
    }
    if (runState.aborted) return Object.assign(base, { cancelled: true });
    base.rows = shown;
    return base;
  } finally {
    searchRuns.delete(requestId);
  }
}

/** Windows-aware "child is inside parent": case-insensitive, normalized separators, segment boundary. */
function isInside(child, parent) {
  if (!child || !parent) return false;
  const norm = (p) => path.resolve(String(p)).replace(/[\\/]+/g, path.sep).replace(/[\\/]+$/, '') + path.sep;
  let c = norm(child), p = norm(parent);
  if (IS_WINDOWS) { c = c.toLowerCase(); p = p.toLowerCase(); }
  return c.startsWith(p);
}

module.exports = {
  EXTENSION_ID,
  UUID_RE,
  IS_WINDOWS,
  notesStore,
  recycle,
  snapshot,
  lastGoodRows,
  lastSnapshotRows,
  thresholds,
  exthostForPid,
  windowForPid,
  openUri,
  openUriForPid,
  focusSession,
  NOTICES_DIR,
  claimNotice,
  releaseNotice,
  writeSteerClaim,
  takeSteerClaim,
  steerUri,
  steerToWindow,
  escapeAttr,
  writeSteerAck,
  waitSteerAck,
  toastXml,
  toastScript,
  showSystemToast,
  focusedPeerAt,
  writeHeartbeat,
  heartbeatNames,
  HEARTBEAT_DIR,
  boardAlive,
  boardVersion,
  versionAtLeast,
  setClaudeCommand,
  claudeCommand,
  installedClaudeFolder,
  windowIdForExthost,
  pidAlive,
  readRegistry,
  endSession,
  applyArchive,
  readArchived,
  readArchivedStrict,
  archivedIds,
  archiveSession,
  unarchiveSession,
  readClaudeArchived,
  archiveSource,
  MUTED_DIR,
  LEGACY_BLINDED_DIR,
  readMuted,
  muteSession,
  unmuteSession,
  LOCKS_DIR,
  readLocks,
  setLocks,
  checkLocks,
  lockGroupOf,
  reconcileLocks,
  GROUPS_DIR,
  MEMBERS_DIR,
  setGroups,
  groupsStore,
  KEPT_DIR,
  KEPT_GRACE_MS,
  readKept,
  createKeptTracker,
  reconcileKept,
  lastMessageAt,
  SHOW_FILE,
  SHOW_MODES,
  readShowMode,
  setShowMode,
  listedSessions,
  windowForTranscript,
  claudeArchivedRows,
  projectFolderName,
  archivePast,
  CODE_USER_DIR,
  CLAUDE_CODE_STATE_DB,
  ARCHIVE_TRANSCRIPTS_DIR,
  transcriptRoots,
  transcriptIndex,
  transcriptOf,
  transcriptFacts,
  titleFromTranscript,
  liveTranscripts,
  stowedTranscripts,
  registryRecords,
  sameFile,
  linkMove,
  copyMove,
  stowTranscript,
  restoreTranscript,
  UNSEEN_DIR,
  SEEN_DIR,
  markUnseen,
  markSeen,
  readUnseen,
  readSeen,
  noteAnswer,
  transcriptExcerpt,
  cleanTitle,
  suggestTitle,
  renameSession,
  normalizeTitle,
  titleSidecar,
  ARCHIVE_DIR,
  SESSIONS_DIR,
  rgProbe,
  RG_BASE,
  run,
  jsonEscaped,
  sessionIndex,
  searchSessions,
  idQuery,
  cancelSearch,
  isInside,
  DATA_DIR,
  USAGE_FILE,
  parseUsageResponse,
  parseAuthStatus,
  fetchUsage,
  usageState,
  refreshUsageIfStale,
  killTree,
};
