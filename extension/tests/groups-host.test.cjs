'use strict';
/*
 * Host side of the groups: the groups message hands core the fields of one op (never the
 * message's own type and seq), answers groupsResult with the page's seq (a throwing store answers
 * ok: false with its message) and refreshes the board; the locks message passes `within` on only
 * when the page named it. The host is booted by tests/shim/host.cjs.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { boot, cleanup, vscode } = require('./shim/host.cjs');

const A = '11111111-2222-4333-8444-555555555555';
const G = '0a0a0a0a-1111-4111-8111-111111111111';
const lastMsg = (posted, type) => posted.filter((m) => m.type === type).pop();

test('a groups message calls core with the op fields only, answers with its seq and refreshes the board', async () => {
  const calls = [];
  const { provider, posted } = boot({ setGroups: (req) => { calls.push(req); return { op: req.op, group: req.group, locked: Boolean(req.lock) }; } });
  let scheduled = 0;
  provider.schedule = () => { scheduled++; };
  await provider.onMessage({ type: 'groups', op: 'move', sessionId: A, group: G, lock: { slot: 1, move: {} }, seq: 4, extra: 'dropped' });
  assert.deepEqual(calls, [{ op: 'move', sessionId: A, group: G, lock: { slot: 1, move: {} } }]);
  assert.deepEqual(lastMsg(posted, 'groupsResult'), { type: 'groupsResult', ok: true, seq: 4, message: '' });
  assert.equal(scheduled, 1);
  await provider.onMessage({ type: 'groups', op: 'create', id: G, name: 'Topic', order: 0, assign: A, seq: 5 });
  await provider.onMessage({ type: 'groups', op: 'rename', id: G, name: 'New' });
  await provider.onMessage({ type: 'groups', op: 'fold', id: G, folded: true, seq: 6 });
  await provider.onMessage({ type: 'groups', op: 'order', orders: { [G]: 3 }, seq: 7 });
  await provider.onMessage({ type: 'groups', op: 'delete', id: G, seq: 8 });
  assert.deepEqual(calls.slice(1), [
    { op: 'create', id: G, name: 'Topic', order: 0, assign: A },
    { op: 'rename', id: G, name: 'New' },
    { op: 'fold', id: G, folded: true },
    { op: 'order', orders: { [G]: 3 } },
    { op: 'delete', id: G },
  ]);
  assert.deepEqual(posted.filter((m) => m.type === 'groupsResult').map((m) => m.seq), [4, 5, null, 6, 7, 8], 'a message without a seq is answered with null');
});

test('a throwing store answers ok: false with the message and its seq, and logs it', async () => {
  const { provider, posted } = boot({ setGroups: () => { throw Object.assign(new Error('a group name cannot be empty'), { code: 'invalid' }); } });
  provider.schedule = () => {};
  await assert.doesNotReject(provider.onMessage({ type: 'groups', op: 'rename', id: G, name: ' ', seq: 9 }));
  assert.deepEqual(lastMsg(posted, 'groupsResult'), { type: 'groupsResult', ok: false, seq: 9, message: 'a group name cannot be empty' });
  assert.ok(vscode.__log.some(([lvl, m]) => lvl === 'error' && /groups rename failed: a group name cannot be empty/.test(m)));
});

test('the locks message passes within on when the page names it, null included, and leaves it out otherwise', async () => {
  const calls = [];
  const { provider } = boot({ setLocks: (req) => { calls.push(req); return { set: 0, moved: 0, cleared: 0 }; } });
  provider.schedule = () => {};
  await provider.onMessage({ type: 'locks', set: { [A]: 1 }, within: G, seq: 1 });
  await provider.onMessage({ type: 'locks', clear: [A], within: null, seq: 2 });
  await provider.onMessage({ type: 'locks', clear: [A], seq: 3 });
  assert.deepEqual(calls, [
    { set: { [A]: 1 }, move: undefined, clear: undefined, within: G },
    { set: undefined, move: undefined, clear: [A], within: null },
    { set: undefined, move: undefined, clear: [A] },
  ]);
});

test.after(() => cleanup());
