'use strict';
/*
 * Which Claude Code binary core.cjs runs: the one setClaudeCommand() points at when its file
 * exists, else `claude` from PATH; and what the board says when that one is too old or missing.
 * The shim stands in for both: a launcher in a folder with a space in its name plays the copy
 * the Claude Code extension ships and leaves its arguments in a file, tests/shim is on PATH.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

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
const TOO_OLD = /Claude Code is too old for Session Board: update the Claude Code extension, or run `claude update`/;
const MISSING = /Claude Code was not found: install the Claude Code extension/;

const bundledDir = path.join(tmp, 'with a space');
const calls = path.join(tmp, 'calls.txt');
const bundled = path.join(bundledDir, core.IS_WINDOWS ? 'claude.cmd' : 'claude');
fs.mkdirSync(bundledDir);
fs.writeFileSync(bundled, core.IS_WINDOWS
  ? '@echo off\r\necho %* >> "' + calls + '"\r\n"' + process.execPath + '" "' + path.join(shimDir, 'claude-shim.js') + '" %*\r\n'
  : '#!/bin/sh\necho "$@" >> "' + calls + '"\nexec "' + process.execPath + '" "' + path.join(shimDir, 'claude-shim.js') + '" "$@"\n', { mode: 0o755 });
function bundledCalls() { try { return fs.readFileSync(calls, 'utf8'); } catch (_) { return ''; } }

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

test('a CLI from before agents --json and get_usage: the board says what to update', async () => {
  process.env.SB_SHIM_OLD = '1';
  try {
    assert.match((await core.snapshot()).error, TOO_OLD);
    assert.match((await core.fetchUsage(FAST)).error, TOO_OLD);
  } finally { delete process.env.SB_SHIM_OLD; }
});

test('no Claude Code at all: the board says so instead of quoting the shell', async () => {
  process.env.PATH = path.join(tmp, 'User');
  try {
    assert.match((await core.snapshot()).error, MISSING);
    assert.match((await core.fetchUsage(FAST)).error, MISSING);
  } finally { process.env.PATH = SHIM_PATH; }
});
