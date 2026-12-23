'use strict';
/*
 * Recycle context, host side: the recycle message asks before the first use, makes the request and
 * answers recycleResult; the requests of this window are followed to their end, and one that did
 * not compact gets /compact into the chat box, in the same process only. core.recycle is scripted.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { boot, cleanup, vscode, core } = require('./shim/host.cjs');

const A = '11111111-2222-4333-8444-555555555555';
const row = (extra) => Object.assign({ sessionId: A, pid: 100, title: 'Spike', name: 'spike', status: 'idle', cwd: 'C:\\x', window: { id: 1, exthostPid: 1 } }, extra);
const snap = (rows) => ({ sessions: rows, limits: {}, usage: null });
const results = (posted) => posted.filter((m) => m.type === 'recycleResult');

/** A scripted core.recycle: `req` is what the session's request reads as. */
function fakeRecycle(o) {
  const f = Object.assign({ on: true, calls: [], req: null, gone: true, off: { ok: true } }, o);
  f.state = () => ({ on: f.on });
  f.turnOn = () => { f.calls.push('on'); if (f.onError) throw new Error(f.onError); f.on = true; };
  f.turnOff = () => { f.calls.push('off'); return f.off; };
  f.request = (r) => { f.calls.push(['request', r && r.sessionId]); return f.answer || { ok: true, id: 'r1' }; };
  f.requestOf = () => f.req;
  f.requestGone = () => f.gone;
  f.refreshHook = () => { if (f.on && f.refreshError) throw new Error(f.refreshError); f.calls.push('refresh'); };
  return f;
}
function start(o, rows) {
  const recycle = fakeRecycle(o);
  const b = boot({ recycle }, { last: snap(rows || [row()]) });
  vscode.__extensions['anthropic.claude-code'] = { packageJSON: { version: (o && o.claude) || '2.1.347' } };
  b.provider.schedule = () => {};
  const delivered = [];
  b.provider.deliverToSession = async (id, text) => { delivered.push([id, text]); return o && o.delivery ? o.delivery : { ok: true }; };
  return Object.assign(b, { recycle, delivered });
}

test('the start of the board brings the hook up to date; when that fails the board starts and the log says why', () => {
  const recycle = core.recycle = fakeRecycle({ on: true });                // activate() runs before boot() puts its patches in
  boot();
  assert.deepEqual(recycle.calls, ['refresh']);
  core.recycle = fakeRecycle({ on: true, refreshError: 'settings.json keeps changing; try again' });
  boot();
  assert.ok(vscode.__log.some(([lvl, m]) => lvl === 'warn' && /hook was not updated.*keeps changing/.test(m)), JSON.stringify(vscode.__log));
});

test('off: the first click asks; No changes nothing, Turn on turns it on and goes on with the request', async () => {
  const b = start({ on: false });
  vscode.__answer = undefined;
  await b.provider.onMessage({ type: 'recycle', sessionId: A });
  assert.deepEqual(b.recycle.calls, []);
  assert.deepEqual(results(b.posted), [{ type: 'recycleResult', sessionId: A, ok: false, code: 'cancelled', message: '' }]);
  vscode.__answer = 'Turn on';
  await b.provider.onMessage({ type: 'recycle', sessionId: A });
  assert.deepEqual(b.recycle.calls, ['on', ['request', A]]);
  assert.equal(results(b.posted).pop().ok, true);
  assert.equal(vscode.__infos.length, 2);
  await b.provider.onMessage({ type: 'recycle', sessionId: A });
  assert.equal(vscode.__infos.length, 2, 'on: it does not ask again');
});

test('the Turn On command while it is on: brings the hook up to date, and says why when it cannot', async () => {
  const b = start({ on: true });
  b.recycle.calls.length = 0;                          // the start of the board does it too
  await vscode.__commands['sessionBoard.recycleOn']();
  assert.deepEqual([b.recycle.calls, vscode.__infos.pop()], [['refresh'], 'Recycle context is on.']);
  b.recycle.refreshError = 'settings.json keeps changing; try again';
  await vscode.__commands['sessionBoard.recycleOn']();
  assert.match(vscode.__errors.pop(), /keeps changing/);
});

test('the first click on a session that was open before: it is on now, and the message says from when this one can use it', async () => {
  const b = start({ on: false, answer: { ok: false, code: 'later', message: 'x' } });
  vscode.__answer = 'Turn on';
  await b.provider.onMessage({ type: 'recycle', sessionId: A });
  assert.match(vscode.__infos[1], /Recycle context is on\. Spike was open before/);
  assert.deepEqual(results(b.posted).pop(), { type: 'recycleResult', sessionId: A, ok: false, code: 'turned-on', message: '' }, 'not shown as a failure');
  await b.provider.onMessage({ type: 'recycle', sessionId: A });
  assert.equal(results(b.posted).pop().code, 'later', 'on already: a plain refusal');
});

test('an older Claude Code: not turned on, and the reason names the version it needs', async () => {
  const b = start({ on: false, claude: '2.1.300' });
  vscode.__answer = 'Turn on';
  await b.provider.onMessage({ type: 'recycle', sessionId: A });
  assert.deepEqual(b.recycle.calls, []);
  assert.match(results(b.posted).pop().message, /Claude Code 2\.1\.322/);
});

test('a refusal and a failed turn-on reach the page with their reason', async () => {
  const b = start({ answer: { ok: false, code: 'blocked', message: 'it waits for your answer first' } });
  await b.provider.onMessage({ type: 'recycle', sessionId: A });
  assert.deepEqual(results(b.posted).pop(), { type: 'recycleResult', sessionId: A, ok: false, code: 'blocked', message: 'it waits for your answer first' });
  const c = start({ on: false, onError: 'settings.json does not parse, so it was left as it is' });
  vscode.__answer = 'Turn on';
  await c.provider.onMessage({ type: 'recycle', sessionId: A });
  assert.deepEqual([results(c.posted).pop().ok, results(c.posted).pop().message], [false, 'settings.json does not parse, so it was left as it is']);
  await c.provider.onMessage({ type: 'recycle', sessionId: 'nope' });
  assert.equal(results(c.posted).length, 1);
});

test('done: the status bar says so once; a running one is left alone', async () => {
  const b = start({ req: { id: 'r1', phase: 'saving', pid: 100 } });
  await b.provider.recycle(A);
  await b.provider.followRecycles(snap([row()]));
  assert.deepEqual([vscode.__status, vscode.__warnings], [[], []]);
  b.recycle.req = { id: 'r1', phase: 'done', pid: 100 };
  await b.provider.followRecycles(snap([row()]));
  await b.provider.followRecycles(snap([row()]));
  assert.deepEqual(vscode.__status, ['Recycled: Spike']);
  assert.deepEqual(b.delivered, []);
});

test('it did not compact: /compact goes into the chat box of the process that was asked, and the warning says what to do', async () => {
  const b = start({ req: { id: 'r1', phase: 'failed', manual: true, pid: 100, reason: 'the session did not compact' } });
  await b.provider.recycle(A);
  await b.provider.followRecycles(snap([row()]));
  assert.deepEqual(b.delivered, [[A, '/compact']]);
  assert.match(vscode.__warnings[0], /Spike \(the session did not compact\).*press Enter within ten minutes/);
});

for (const [name, rows, manual] of [
  ['it ended since', [], true],
  ['it runs in another process now', [row({ pid: 200 })], true],
  ['there is no checkpoint to come back', [row()], false],
]) {
  test('no /compact when ' + name, async () => {
    const b = start({ req: { id: 'r1', phase: 'failed', manual, pid: 100, reason: 'x' } });
    await b.provider.recycle(A);
    await b.provider.followRecycles(snap(rows));
    assert.deepEqual(b.delivered, []);
    assert.equal(vscode.__warnings.length, 1);
  });
}

test('a poll that cannot read the request keeps following it: the next poll that reads its end acts on it', async () => {
  const b = start({ req: { id: 'r1', phase: 'saving', pid: 100 } });
  await b.provider.recycle(A);
  Object.assign(b.recycle, { req: null, gone: false });         // the file is there, busy for this one read
  await b.provider.followRecycles(snap([row()]));
  Object.assign(b.recycle, { req: { id: 'r1', phase: 'failed', manual: true, pid: 100, reason: 'the session did not compact' } });
  await b.provider.followRecycles(snap([row()]));
  assert.deepEqual(b.delivered, [[A, '/compact']]);
  assert.equal(vscode.__warnings.length, 1);
});

test('the request of another window is not followed here', async () => {
  const b = start({ req: { id: 'other', phase: 'failed', manual: true, pid: 100, reason: 'x' } });
  await b.provider.followRecycles(snap([row()]));
  await b.provider.recycle(A);                                   // this one's record was replaced by the other window's
  await b.provider.followRecycles(snap([row()]));
  assert.deepEqual([b.delivered, vscode.__warnings], [[], []]);
});

test('the two commands: on says so, off says so or why not', async () => {
  const b = start({ on: true, off: { ok: false, message: 'a session is being recycled right now; try again in a minute' } });
  await vscode.__commands['sessionBoard.recycleOff']();
  assert.match(vscode.__warnings[0], /being recycled right now/);
  b.recycle.off = { ok: true };
  await vscode.__commands['sessionBoard.recycleOff']();
  await vscode.__commands['sessionBoard.recycleOn']();
  assert.deepEqual(vscode.__infos, ['Recycle context is off.', 'Recycle context is on.']);
});

test.after(cleanup);
