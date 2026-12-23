'use strict';
/*
 * Which auto-compact window a session is measured against: that of its model in modelSettings,
 * where /autocompact saves it, else the one at the top level of settings.json.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-context-limit-'));
process.env.USERPROFILE = process.env.HOME = tmp;                          // never the user's own settings.json
process.env.LOCALAPPDATA = process.env.XDG_DATA_HOME = tmp;
process.env.SB_CODE_USER_DIR = path.join(tmp, 'User');
process.env.SB_HEARTBEAT_DIR = path.join(tmp, 'heartbeats');
process.env.SB_WINDOW_MAP = JSON.stringify({ [process.pid]: { windowId: 7, exthostPid: 4242 } });
process.env.PATH = path.join(__dirname, 'shim') + path.delimiter + process.env.PATH;
delete process.env.CONTEXT_GUARD_THRESHOLD_TOKENS;
const settingsFile = path.join(tmp, '.claude', 'settings.json');
const project = path.join(tmp, '.claude', 'projects', 'proj');

const ROWS = [
  ['11111111-2222-4333-8444-555555555555', 'claude-opus-5-5', 340000],
  ['22222222-2222-4333-8444-555555555555', 'us.anthropic.claude-haiku-5-5-20260901-v1:0', 90000],
  ['33333333-2222-4333-8444-555555555555', 'claude-opus-5-6', 50000],
  ['44444444-2222-4333-8444-555555555555', 'claude-sonnet-5-5', 60000],
];
const transcript = (dir, [id, model, tokens]) => {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, id + '.jsonl'), JSON.stringify({ type: 'user', message: { role: 'user', content: 'hello' }, sessionId: id }) + '\n'
    + JSON.stringify({ type: 'assistant', message: { role: 'assistant', model, content: [], usage: { input_tokens: tokens } }, sessionId: id }) + '\n');
};
for (const row of ROWS) transcript(project, row);
process.env.SB_SHIM_AGENTS = JSON.stringify(ROWS.map(([sessionId]) => ({ sessionId, pid: process.pid, status: 'idle', cwd: tmp, name: 'x' })));
const core = require('../core.cjs');

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

async function marks(settings, before) {
  fs.writeFileSync(settingsFile, (before || '') + JSON.stringify(settings));
  const snap = await core.snapshot();
  assert.equal(snap.error, null);
  return { board: snap.limits, rows: ROWS.map(([id]) => snap.sessions.find((s) => s.sessionId === id)).map((s) => s.contextLimits) };
}

test('the window of the session\'s model counts, also under a longer spelling of its name; auto means no number; without an entry the top level counts', async () => {
  const none = { compact: null, save: null };
  assert.deepEqual(await marks({ modelSettings: { 'claude-opus-5-5': { autoCompactWindow: 1000000 }, 'claude-haiku-5-5[1m]': { autoCompactWindow: 200000 }, 'claude-sonnet-5-5': { autoCompactWindow: 'auto' } } }),
    { board: none, rows: [{ compact: 1000000, save: 920000 }, { compact: 200000, save: 184000 }, null, none] });
  assert.deepEqual(await marks({ autoCompactWindow: 400000, modelSettings: { 'claude-sonnet-5-5': { autoCompactWindow: 'auto' }, 'claude-opus-5-5': { effort: 'high' } } }),
    { board: { compact: 400000, save: 368000 }, rows: [null, null, null, none] }, 'auto replaces the top level too');
  assert.deepEqual(await marks({}), { board: none, rows: [null, null, null, null] });
});

test('two spellings of one model: the plain name counts, whichever comes first in the file', async () => {
  const plain = ['claude-opus-5-5', { autoCompactWindow: 200000 }], longer = ['claude-opus-5-5[1m]', { autoCompactWindow: 900000 }];
  for (const order of [[plain, longer], [longer, plain]]) {
    assert.deepEqual((await marks({ modelSettings: Object.fromEntries(order) })).rows[0], { compact: 200000, save: 184000 }, order[0][0] + ' first');
  }
});

test('a settings.json with a byte order mark in front counts as well', async () => {
  assert.deepEqual((await marks({ autoCompactWindow: 400000 }, '\uFEFF')).board, { compact: 400000, save: 368000 });
});

test('an ended session is measured the same way', async () => {
  const id = '55555555-2222-4333-8444-555555555555';
  transcript(path.join(tmp, '.claude', 'projects', core.projectFolderName('d:/code/repo')), [id, 'claude-opus-5-5', 340000]);
  core.writeHeartbeat(4242, 'nima-ghorbani.session-board-vscode', 'win', false, '0.16.0', 'd:/code/repo');
  fs.writeFileSync(settingsFile, JSON.stringify({ modelSettings: { 'claude-opus-5-5': { autoCompactWindow: 1000000 } } }));
  assert.deepEqual(core.listedSessions(new Set(), new Set(), new Set()).ended.map((r) => [r.sessionId, r.contextLimits]), [[id, { compact: 1000000, save: 920000 }]]);
});
