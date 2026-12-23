'use strict';
/*
 * Which Claude Code binary core.cjs runs: the one setClaudeCommand() points at when its file
 * exists and answers, else `claude` from PATH; how it is started; and what the board says when
 * neither answers.
 * The shim stands in for both: a launcher in a folder with a space in its name plays the copy
 * the Claude Code extension ships and leaves its arguments in a file, tests/shim is on PATH.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, ChildProcess } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-claude-command-'));
process.env.LOCALAPPDATA = tmp;
process.env.XDG_DATA_HOME = tmp;
process.env.SB_CODE_USER_DIR = path.join(tmp, 'User');   // never the real state.vscdb
const sessionsDir = path.join(tmp, 'sessions');
const projectsDir = path.join(tmp, 'projects');
fs.mkdirSync(sessionsDir);
fs.mkdirSync(path.join(projectsDir, 'proj'), { recursive: true });
process.env.SB_SESSIONS_DIR = sessionsDir;
process.env.SB_PROJECTS_DIR = projectsDir;
process.env.SB_HEARTBEAT_DIR = path.join(tmp, 'heartbeats');
process.env.SB_WINDOW_MAP = JSON.stringify({ [process.pid]: { windowId: 7, exthostPid: 4242 } });
const shimDir = path.join(__dirname, 'shim');
const SHIM_PATH = shimDir + path.delimiter + process.env.PATH;
process.env.PATH = SHIM_PATH;
const core = require('../core.cjs');

const A = '11111111-2222-4333-8444-555555555555';
fs.writeFileSync(path.join(projectsDir, 'proj', A + '.jsonl'),   // before the first snapshot indexes the folder
  JSON.stringify({ type: 'user', message: { role: 'user', content: 'Fix the walnut threshold' }, sessionId: A }) + '\n');
const FAST = { minIntervalMs: 0, timeoutMs: 20000 };
const onWindows = { skip: !core.IS_WINDOWS && 'how Windows starts programs' };

const calls = path.join(tmp, 'calls.txt');
/** A launcher that notes its arguments and plays Claude Code; `old`: its own SB_SHIM_OLD, whatever PATH has. */
function launcher(folder, old) {
  const dir = path.join(tmp, folder);
  const file = path.join(dir, core.IS_WINDOWS ? 'claude.cmd' : 'claude');
  const shim = '"' + process.execPath + '" "' + path.join(shimDir, 'claude-shim.js') + '" ';
  fs.mkdirSync(dir);
  fs.writeFileSync(file, core.IS_WINDOWS
    ? '@echo off\r\n' + (old ? 'set SB_SHIM_OLD=' + old + '\r\n' : '') + 'set "SB_SHIM_CALLS=' + calls + '"\r\n' + shim + '%*\r\n'
    : '#!/bin/sh\n' + (old ? 'export SB_SHIM_OLD=' + old + '\n' : '') + 'export SB_SHIM_CALLS="' + calls + '"\nexec ' + shim + '"$@"\n', { mode: 0o755 });
  return file;
}
const bundled = launcher('with a space');
const oldBundled = launcher('an old one', '1');
/** A `claude` of two script lines, one for cmd.exe and one for sh. */
function script(folder, cmd, sh) {
  const file = path.join(tmp, folder, core.IS_WINDOWS ? 'claude.cmd' : 'claude');
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, core.IS_WINDOWS ? '@echo off\r\n' + cmd + '\r\n' : '#!/bin/sh\n' + sh + '\n', { mode: 0o755 });
  return file;
}
const notSignedIn = script('fails here', 'echo boom: not signed in 1>&2\r\nexit /b 1', 'echo "boom: not signed in" >&2\nexit 1');
const NOBODY = path.join(tmp, 'User');                                    // a PATH without any claude
function bundledCalls() { try { return fs.readFileSync(calls, 'utf8'); } catch (_) { return ''; } }
const callCount = () => bundledCalls().split('\n').filter((l) => l.trim()).length;

test.beforeEach(() => { fs.rmSync(calls, { force: true }); core.setClaudeCommand(null); });
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('claudeCommand: the given file when it exists, else claude from PATH, asked again on every call', () => {
  assert.equal(core.claudeCommand(), 'claude');
  let answer = bundled;
  core.setClaudeCommand(() => answer);
  assert.equal(core.claudeCommand(), bundled);
  answer = path.join(tmp, 'gone', 'claude.exe');
  assert.equal(core.claudeCommand(), 'claude', 'an extension folder that an update removed');
  answer = null;
  assert.equal(core.claudeCommand(), 'claude', 'no Claude Code extension');
});

test('sessions, usage and account come from the given binary, also with a space in its path', async () => {
  core.setClaudeCommand(() => bundled);
  const snap = await core.snapshot();
  assert.ok(!snap.error, String(snap.error));
  const u = await core.fetchUsage(FAST);
  assert.equal(u.error, null);
  assert.equal(u.windows.five_hour.usedPct, 42.4);
  assert.equal(u.accountError, null);
  assert.equal(u.account.email, 'dev@example.com');
  assert.match(bundledCalls(), /agents --json/);
  assert.match(bundledCalls(), /stream-json/);
  assert.match(bundledCalls(), /auth status --json/);
});

test('a title suggestion comes from the given binary', async () => {
  core.setClaudeCommand(() => bundled);
  const r = await core.suggestTitle(A, { timeoutMs: 20000 });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.match(bundledCalls(), /--output-format text/);
});

test('a background job is stopped by the given binary', { skip: !core.IS_WINDOWS && 'ending a session needs Windows' }, async () => {
  const child = spawn(process.execPath, ['-e', 'setTimeout(function () {}, 60000)'], { stdio: 'ignore' });
  try {
    fs.writeFileSync(path.join(sessionsDir, child.pid + '.json'), JSON.stringify({ sessionId: A, status: 'idle', procStart: '0' }));
    process.env.SB_SHIM_AGENTS = JSON.stringify([{ id: A.slice(0, 8), sessionId: A, pid: child.pid, status: 'idle', kind: 'background', cwd: tmp, name: 'bg' }]);
    process.env.SB_SHIM_STOP_KILL_PID = String(child.pid);
    core.setClaudeCommand(() => bundled);
    await core.snapshot();
    const out = await core.endSession(A, {});
    assert.deepEqual([out.ok, out.via], [true, 'claude stop'], JSON.stringify(out));
    assert.match(bundledCalls(), /stop 11111111/);
  } finally {
    delete process.env.SB_SHIM_AGENTS;
    delete process.env.SB_SHIM_STOP_KILL_PID;
    try { child.kill(); } catch (_) { /* gone */ }
  }
});

test('without the given file the CLI on PATH answers', async () => {
  core.setClaudeCommand(() => path.join(tmp, 'gone', 'claude.exe'));
  const snap = await core.snapshot();
  assert.ok(!snap.error, String(snap.error));
  assert.equal(bundledCalls(), '');
});

test('every Claude Code is from before agents --json and get_usage: the board names the update that helps the one it ran', async () => {
  process.env.SB_SHIM_OLD = '1';
  try {
    const errors = async () => [(await core.snapshot()).error, (await core.fetchUsage(FAST)).error];
    const usage = 'this Claude Code does not report usage to Session Board: ';
    const current = '; if it is up to date, update Session Board';
    const both = 'install or update the Claude Code extension, or run `claude update`';
    assert.deepEqual(await errors(), ['Claude Code is too old for Session Board: run `claude update`', usage + 'run `claude update`' + current], 'the browser page: no extension to update');
    core.setClaudeCommand(() => null);
    assert.deepEqual(await errors(), ['Claude Code is too old for Session Board: ' + both, usage + both + current], 'VS Code, the extension ships no binary');
    core.setClaudeCommand(() => oldBundled);
    assert.deepEqual(await errors(), ['Claude Code is too old for Session Board: update the Claude Code extension', usage + 'update the Claude Code extension' + current], '`claude update` would not change this one');
  } finally { delete process.env.SB_SHIM_OLD; }
});

test('the given binary is too old and the one on PATH is not: PATH answers in the same call, and is asked first from then on', async () => {
  core.setClaudeCommand(() => oldBundled);
  const snap = await core.snapshot();
  assert.deepEqual([snap.error, callCount(), core.claudeCommand()], [null, 1, 'claude']);
  assert.equal((await core.fetchUsage(FAST)).windows.five_hour.usedPct, 42.4);
  assert.equal(callCount(), 1, 'the old one is not asked again');
  core.setClaudeCommand(() => oldBundled);
  const u = await core.fetchUsage(FAST);
  assert.deepEqual([u.error, core.claudeCommand()], [null, 'claude'], 'the usage reply tells too');
});

test('one so old that it does not know the options of the usage call: PATH is asked for usage, and without one the board names the update', async () => {
  const ancient = launcher('older still', 'ancient');
  core.setClaudeCommand(() => ancient);
  assert.deepEqual([(await core.fetchUsage(FAST)).error, core.claudeCommand()], [null, 'claude']);
  core.setClaudeCommand(() => ancient);
  process.env.SB_SHIM_OLD = 'ancient';
  try { assert.equal((await core.fetchUsage(FAST)).error, 'Claude Code is too old for Session Board: update the Claude Code extension'); }
  finally { delete process.env.SB_SHIM_OLD; }
});

test('PATH was preferred and stops answering: the given binary gets the question again', async () => {
  let file = oldBundled;
  core.setClaudeCommand(() => file);
  await core.snapshot();
  assert.equal(core.claudeCommand(), 'claude');
  file = bundled;
  assert.equal(core.claudeCommand(), bundled, 'an updated extension is another file, so it comes first again');
  const text = fs.readFileSync(oldBundled, 'utf8');
  const noProgram = path.join(tmp, 'no program on PATH');
  fs.mkdirSync(noProgram);
  fs.writeFileSync(path.join(noProgram, core.IS_WINDOWS ? 'claude.exe' : 'claude'), 'no program', { mode: 0o755 });
  const only = (dir) => dir + path.delimiter + (core.IS_WINDOWS ? path.join(process.env.SystemRoot, 'System32') : '/bin');
  for (const [env, value, what] of [['SB_SHIM_OLD', '1', 'an old one is on PATH now'], ['PATH', NOBODY, 'none is on PATH any more'],
    ['PATH', only(path.dirname(notSignedIn)), 'the one on PATH fails with an error of its own'], ['PATH', only(noProgram), 'the one on PATH does not start any more']]) {
    file = oldBundled;
    core.setClaudeCommand(() => file);
    await core.snapshot();
    assert.equal(core.claudeCommand(), 'claude', what);
    fs.writeFileSync(oldBundled, text.replace(/^(set|export) SB_SHIM_OLD=1/m, '$1 SB_SHIM_OLD=0'));   // repaired in place
    process.env[env] = value;
    try { assert.deepEqual([(await core.snapshot()).error, core.claudeCommand()], [null, oldBundled], what); }
    finally {
      delete process.env.SB_SHIM_OLD;
      process.env.PATH = SHIM_PATH;
      fs.writeFileSync(oldBundled, text);
    }
  }
});

test('PATH was preferred and is gone, and the given binary is as old as before: the board names the update, not "not found"', async () => {
  core.setClaudeCommand(() => oldBundled);
  await core.snapshot();
  assert.equal(core.claudeCommand(), 'claude');
  process.env.PATH = NOBODY;
  try { assert.equal((await core.snapshot()).error, 'Claude Code is too old for Session Board: update the Claude Code extension'); }
  finally { process.env.PATH = SHIM_PATH; }
});

test('the one on PATH fails too, by its own error or by the time limit: the board names what helps the given binary and stays with it', async () => {
  const update = 'Claude Code is too old for Session Board: update the Claude Code extension';
  core.setClaudeCommand(() => oldBundled);
  process.env.PATH = path.dirname(notSignedIn);
  try {
    assert.deepEqual([(await core.snapshot()).error, core.claudeCommand()], [update, oldBundled]);
    assert.match((await core.fetchUsage(FAST)).error, /^this Claude Code does not report usage to Session Board: update the Claude Code extension/);
    assert.equal(core.claudeCommand(), oldBundled);
  } finally { process.env.PATH = SHIM_PATH; }
  process.env.SB_SHIM_AGENTS = 'hang';
  process.env.SB_SHIM_PIDFILE = path.join(tmp, 'hang-2.pid');
  try { assert.deepEqual([(await core.snapshot({ agentsTimeoutMs: 3000 })).error, core.claudeCommand()], [update, oldBundled]); }
  finally {
    delete process.env.SB_SHIM_AGENTS;
    delete process.env.SB_SHIM_PIDFILE;
  }
});

test('another program called claude is on PATH, which ends well and prints something else: it is not taken for an answer', async () => {
  const other = script('a wrapper', 'echo Welcome', 'echo Welcome');
  const update = 'Claude Code is too old for Session Board: update the Claude Code extension';
  core.setClaudeCommand(() => oldBundled);
  process.env.PATH = path.dirname(other);
  try {
    assert.deepEqual([(await core.snapshot()).error, core.claudeCommand()], [update, oldBundled]);
    assert.match((await core.fetchUsage(FAST)).error, /^this Claude Code does not report usage/);
    assert.equal(core.claudeCommand(), oldBundled);
    const breaks = script('breaks', 'exit /b 3', 'exit 3');
    core.setClaudeCommand(() => breaks);
    assert.equal((await core.fetchUsage(FAST)).accountError, 'claude exited with 3', 'the account too');
  } finally { process.env.PATH = SHIM_PATH; }
});

test('one lists sessions, the other one does not, and neither reports usage: they do not take turns, so usage is not asked for at every poll', async () => {
  const usage = 'this Claude Code does not report usage to Session Board: ';
  const current = '; if it is up to date, update Session Board';
  const listsOnly = launcher('lists sessions', 'usage');
  const ancient = launcher('knows nothing', 'ancient');
  for (const [given, onPath, first, text] of [
    [listsOnly, 'ancient', listsOnly, usage + 'update the Claude Code extension' + current],
    [oldBundled, 'usage', 'claude', usage + 'install or update the Claude Code extension, or run `claude update`' + current],
    [ancient, 'usage', 'claude', usage + 'install or update the Claude Code extension, or run `claude update`' + current],
  ]) {
    process.env.SB_SHIM_OLD = onPath;
    core.setClaudeCommand(() => given);
    try {
      assert.equal((await core.snapshot()).error, null);
      assert.equal((await core.fetchUsage(FAST)).error, text);
      for (let i = 0; i < 2; i++) {
        assert.equal((await core.snapshot()).error, null);
        assert.equal(core.claudeCommand(), first);
        assert.equal(core.refreshUsageIfStale(300000), null, onPath + ': the next poll asks again');
      }
    } finally { delete process.env.SB_SHIM_OLD; }
  }
});

test('the given binary does not start: PATH answers; without one the board shows the reason', async () => {
  const broken = path.join(tmp, 'broken-claude.exe');
  fs.writeFileSync(broken, 'no program');
  core.setClaudeCommand(() => broken);
  assert.deepEqual([(await core.snapshot()).error, core.claudeCommand()], [null, broken]);
  core.setClaudeCommand(() => broken);
  process.env.PATH = NOBODY;
  try { assert.match((await core.snapshot()).error, /claude agents --json failed: .*spawn/); }
  finally { process.env.PATH = SHIM_PATH; }
});

test('the given binary is no program, though it may be run: PATH answers', async () => {
  const broken = path.join(tmp, 'broken too', 'claude.exe');
  fs.mkdirSync(path.dirname(broken));
  fs.writeFileSync(broken, 'no program', { mode: 0o755 });                 // Linux hands it to /bin/sh, which starts and fails
  core.setClaudeCommand(() => broken);
  assert.deepEqual([(await core.snapshot()).error, core.claudeCommand()], [null, broken]);
});

test('the given binary crashes: PATH answers; without one the board says that it crashed', async () => {
  const bun = ['============', 'Bun v1.3.14 Windows x64', '', 'panic(main thread): Segmentation fault at address 0x8', 'oh no: Bun has crashed. This indicates a bug in Bun, not your code.'];
  const crashes = [                                                         // Bun ends its own report with 3, on Windows; 134: abort()
    [script('crashes in Bun', bun.map((l) => (l ? 'echo ' + l + ' 1>&2' : 'echo. 1>&2')).join('\r\n') + '\r\nexit /b 3', bun.map((l) => "echo '" + l + "' >&2").join('\n') + '\nexit 3'), 'exit code 3'],
    [script('aborts', 'exit /b 134', 'exit 134'), 'exit code 134'],
    core.IS_WINDOWS ? [script('crashes', 'exit -1073741819', ''), 'exit code 0xC0000005'] : [script('crashes', '', 'kill -SEGV $$'), 'SIGSEGV'],
  ];
  for (const [crash, how] of crashes) {
    core.setClaudeCommand(() => crash);
    assert.deepEqual([(await core.snapshot()).error, core.claudeCommand()], [null, crash], how);
    process.env.PATH = NOBODY;
    const text = 'Claude Code crashed (' + how + '): update the Claude Code extension';
    try { assert.deepEqual([(await core.snapshot()).error, (await core.fetchUsage(FAST)).error], [text, text]); }
    finally { process.env.PATH = SHIM_PATH; }
  }
});

test('nobody is signed in and the given binary breaks: the answer of the one on PATH counts, though it ends with 1', async () => {
  const breaks = script('breaks too', 'exit /b 3', 'exit 3');
  core.setClaudeCommand(() => breaks);
  process.env.SB_SHIM_AUTH = 'loggedout';
  try {
    const u = await core.fetchUsage(FAST);
    assert.deepEqual([u.account && u.account.loggedIn, u.accountError], [false, null]);
  } finally { delete process.env.SB_SHIM_AUTH; }
});

test('the given binary crashes once: PATH answers that question only, and usage is not asked for at every poll meanwhile', async () => {
  const flag = path.join(tmp, 'crash.now');
  const good = fs.readFileSync(bundled, 'utf8');
  const file = script('crashes once', 'if exist "' + flag + '" exit /b 3\r\n' + good.replace('@echo off\r\n', ''), '[ -e "' + flag + '" ] && exit 3\n' + good.replace('#!/bin/sh\n', ''));
  fs.writeFileSync(flag, '');
  core.setClaudeCommand(() => file);
  process.env.SB_SHIM_BODY = '{"rate_limits_available":true}';              // a reply of PATH that the board cannot read is an error too
  try {
    assert.equal((await core.snapshot()).error, null);
    assert.match((await core.fetchUsage(FAST)).error, /shape|changed/i);
    assert.equal(callCount(), 0);
    assert.equal(core.refreshUsageIfStale(300000), null, 'PATH has just answered');
    fs.rmSync(flag);
    assert.equal((await core.snapshot()).error, null);
    assert.equal(callCount(), 1, 'the healthy one is asked again');
  } finally { delete process.env.SB_SHIM_BODY; }
});

test('the extension is updated while the old binary is asked for usage: its error does not count as an answer of the new one', async () => {
  const listsOnly = launcher('before the update', 'usage');
  let file = listsOnly;
  process.env.SB_SHIM_OLD = 'usage';
  core.setClaudeCommand(() => file);
  try {
    const asked = core.fetchUsage(FAST);
    file = bundled;                                                         // while the question is under way
    assert.match((await asked).error, /does not report usage/);
    assert.equal(core.claudeCommand(), bundled);
    delete process.env.SB_SHIM_OLD;
    const next = core.refreshUsageIfStale(300000);
    assert.ok(next, 'the new one would not be asked for five minutes');
    await next;
    assert.equal((await core.fetchUsage(FAST)).error, null);
    assert.equal(core.refreshUsageIfStale(300000), null);
  } finally { delete process.env.SB_SHIM_OLD; }
});

test('the system has no file handles left: the board says that, not "not found", and nothing throws', async (t) => {
  t.mock.method(ChildProcess.prototype, 'spawn', function () {              // what Node does then: a child without stdin, and the error later
    process.nextTick(() => this.emit('error', Object.assign(new Error('spawn claude EMFILE'), { code: 'EMFILE', syscall: 'spawn claude' })));
    return -4066;
  });
  assert.equal((await core.snapshot()).error, 'claude agents --json failed: spawn claude EMFILE');
  assert.equal((await core.fetchUsage(FAST)).error, 'spawn claude EMFILE');
  const r = await core.suggestTitle(A, { timeoutMs: 20000 });
  assert.deepEqual([r.ok, r.message], [false, 'spawn claude EMFILE']);
});

test('a binary that is there and fails: its own line is shown, never "not found", also with no claude on PATH', async () => {
  try {
    for (const [resolver, onPath] of [[() => notSignedIn, NOBODY], [null, path.dirname(notSignedIn)]]) {
      core.setClaudeCommand(resolver);
      process.env.PATH = onPath;
      assert.match((await core.snapshot()).error, /^claude agents --json failed: boom: not signed in/);
      const u = await core.fetchUsage(FAST);
      assert.match(u.error, /^boom: not signed in/);
      assert.match(u.accountError, /^boom: not signed in/);
    }
  } finally { process.env.PATH = SHIM_PATH; }
});

test('a session whose title quotes the too old message does not make the board ask twice', async () => {
  process.env.SB_SHIM_AGENTS = JSON.stringify([{ sessionId: A, pid: process.pid, status: 'idle', cwd: tmp, name: "Unsupported control request subtype: get_usage and unknown option '--json'" }]);
  process.env.SB_SHIM_CALLS = calls;                                      // the one on PATH counts too
  core.setClaudeCommand(() => bundled);
  try {
    assert.equal((await core.snapshot()).error, null);
    assert.deepEqual([callCount(), core.claudeCommand()], [1, bundled]);
  } finally {
    delete process.env.SB_SHIM_AGENTS;
    delete process.env.SB_SHIM_CALLS;
  }
});

test('a program is started without a shell: a %NAME% in its path is a name, not a variable, and runs nothing', onWindows, async () => {
  const dir = path.join(tmp, '100%SB_DIR% done');
  const exe = path.join(dir, 'claude.exe');
  const ran = path.join(tmp, 'ran.txt');
  const answer = path.join(tmp, 'answer.cjs');
  fs.mkdirSync(dir);
  try { fs.linkSync(process.execPath, exe); } catch (_) { fs.copyFileSync(process.execPath, exe); }   // node plays the program
  fs.writeFileSync(answer, "if (/agents$/.test(process.argv[1] || '')) { process.stdout.write('[]'); process.exit(0); }\n");
  process.env.NODE_OPTIONS = '--require "' + answer.replace(/\\/g, '/') + '"';
  process.env.SB_DIR = 'x" & echo RAN> "' + ran + '" & rem "';
  process.env.PATH = NOBODY;
  core.setClaudeCommand(() => exe);
  try {
    assert.equal((await core.snapshot()).error, null);
    assert.equal(fs.existsSync(ran), false);
  } finally {
    delete process.env.NODE_OPTIONS;
    delete process.env.SB_DIR;
    process.env.PATH = SHIM_PATH;
  }
});

test('no Claude Code at all: the board says so instead of quoting the shell, and does not search the PATH itself', async (t) => {
  const dead = path.join(tmp, 'a-drive-that-may-be-gone');
  process.env.PATH = dead;
  const looks = t.mock.method(fs, 'existsSync');
  try {
    const page = 'Claude Code was not found: put the `claude` command on your PATH';
    const u = await core.fetchUsage(FAST);
    assert.deepEqual([(await core.snapshot()).error, u.error, u.accountError, (await core.suggestTitle(A, { timeoutMs: 20000 })).message], [page, page, page, page]);
    core.setClaudeCommand(() => null);
    assert.equal((await core.snapshot()).error, 'Claude Code was not found: install the Claude Code extension, or put the `claude` command on your PATH');
    assert.deepEqual(looks.mock.calls.filter((c) => String(c.arguments[0]).startsWith(dead)).length, 0, 'a lookup on a dead network drive would hold the extension host');
  } finally { process.env.PATH = SHIM_PATH; }
});

test('a session list that does not come in time: the board says so, and no process is left behind', async () => {
  const pidFile = path.join(tmp, 'hang.pid');
  process.env.SB_SHIM_AGENTS = 'hang';
  process.env.SB_SHIM_PIDFILE = pidFile;
  try {
    const started = Date.now();
    const snap = await core.snapshot({ agentsTimeoutMs: 3000 });
    assert.ok(Date.now() - started < 15000, 'the board does not wait for the process it gave up on');
    assert.equal(snap.error, 'claude agents --json failed: claude did not answer within 3 s');
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    for (let i = 0; i < 50 && core.pidAlive(pid); i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(core.pidAlive(pid), false, 'the shell alone was ended before, and claude lived on');
  } finally {
    delete process.env.SB_SHIM_AGENTS;
    delete process.env.SB_SHIM_PIDFILE;
  }
});
