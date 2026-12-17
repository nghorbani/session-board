'use strict';
/*
 * Recycle context on the snapshot (core.cjs): `recycle` on the snapshot and on every live row, and
 * a poll that failed, whose old rows must not end a request. The CLI is the shim; the data folder,
 * the registry and the window map are temp dirs or env seams.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-recycle-core-'));
process.env.LOCALAPPDATA = tmp;
process.env.XDG_DATA_HOME = tmp;
process.env.SB_CODE_USER_DIR = path.join(tmp, 'User');   // never the real state.vscdb
process.env.SB_SESSIONS_DIR = path.join(tmp, 'sessions');
process.env.SB_PROJECTS_DIR = path.join(tmp, 'projects');
process.env.SB_HEARTBEAT_DIR = path.join(tmp, 'heartbeats');
for (const d of ['sessions', 'projects']) fs.mkdirSync(path.join(tmp, d));
process.env.SB_WINDOW_MAP = JSON.stringify({ [process.pid]: { windowId: 7, exthostPid: 4242 } });
process.env.PATH = path.join(__dirname, 'shim') + path.delimiter + process.env.PATH;
const core = require('../core.cjs');
const { createStore } = require('../recycle-hook.cjs');

const A = '11111111-2222-4333-8444-555555555555';
const opts = { skip: core.IS_WINDOWS ? false : 'Recycle context is Windows only' };
const store = createStore(path.join(core.DATA_DIR, 'recycle'), { patience: 0 });

test('a poll that failed ends no request on the word of its old rows; the next good one does', opts, async () => {
  process.env.SB_SHIM_AGENTS = JSON.stringify([{ sessionId: A, pid: process.pid, status: 'idle', cwd: tmp, name: 'me', kind: 'interactive' }]);
  let snap = await core.snapshot();
  assert.deepEqual(snap.recycle, { on: false });
  assert.match(snap.sessions[0].recycle.blocked, /120k/);
  store.createRequest(A, { pid: process.pid });
  const req = store.readRequest(A);
  store.setPhase(A, req, 'saving', {});
  req.times.saving -= 60000;                            // told to save a minute ago
  store.writeText(store.requestFile(A), JSON.stringify(req));
  const good = process.env.SB_SHIM_AGENTS;
  process.env.SB_SHIM_AGENTS = 'not json';
  snap = await core.snapshot();
  assert.equal(snap.stale, true);
  assert.equal(snap.sessions[0].status, 'idle', 'the row as it was before');
  assert.deepEqual([store.readRequest(A).phase, snap.sessions[0].recycle.phase], ['saving', 'saving']);
  process.env.SB_SHIM_AGENTS = good;
  snap = await core.snapshot();
  assert.deepEqual([snap.sessions[0].recycle.phase, snap.sessions[0].recycle.reason], ['failed', 'it was interrupted while it saved']);
});

test.after(() => { fs.rmSync(tmp, { recursive: true, force: true }); });
