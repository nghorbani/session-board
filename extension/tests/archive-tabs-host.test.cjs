'use strict';
/*
 * Archive closes the session's Claude Code tab: in this window right after an archive that
 * worked (a running session ended and archived, or an ended one archived), and in every window on
 * the first poll that sees a session newly archived on the board. A tab is Claude Code's when its
 * webview viewType names claudeVSCodePanel, and the session's when its label is the session's
 * title cut to 200 code points (Claude Code cuts it so, and pads a duplicate with spaces).
 * Exactly one such tab is closed; none or several are left open. The host is booted by
 * tests/shim/host.cjs.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { boot, vscode } = require('./shim/host.cjs');

const A = '11111111-2222-4333-8444-555555555555';
const B = '22222222-3333-4444-8555-666666666666';
const claudeTab = (label) => ({ label, input: new vscode.TabInputWebview('mainThreadWebview-claudeVSCodePanel') });
const textTab = (label) => ({ label, input: new vscode.TabInputText({ fsPath: 'C:\\x\\' + label }) });
const tabsOpen = (...tabs) => { vscode.__tabGroups.push({ tabs }); return tabs; };
const W1 = { id: 1, label: 'here' };
const W2 = { id: 2, label: 'there' };
const lastWith = (title, ended, win) => ({ thisWindowId: 1, sessions: [{ sessionId: A, pid: 100, title, name: 'spike', status: 'idle', cwd: 'C:\\x', window: win || W1, archived: false }], ended: ended || [], limits: {}, usage: null });
const logged = (re) => vscode.__log.some(([, m]) => re.test(m));
const quiet = { windowIdForExthost: () => 1, refreshUsageIfStale: () => null };

test('an archive that worked closes the one Claude Code tab with the session\'s title; a file with that name and other Claude Code tabs stay', async () => {
  const { provider, posted } = boot({ endSession: async () => ({ ok: true, code: 'ended', archived: true }) }, { last: lastWith('Spike') });
  const [spike] = tabsOpen(claudeTab('Spike'), textTab('Spike'), claudeTab('Other'));
  await provider.endSession(A, false, true);
  assert.deepEqual(vscode.__closedTabs, [spike]);
  assert.equal(posted.filter((m) => m.type === 'endResult').pop().ok, true);
  assert.ok(logged(/archive 1111.*closed its Claude Code tab/));
});

test('an archive that did not archive, a cancelled one and a plain End close no tab', async () => {
  for (const [result, archive] of [
    [{ ok: true, code: 'ended', archived: false, archiveError: 'EACCES: permission denied' }, true],
    [{ ok: false, code: 'failed', message: 'access denied' }, true],
    [{ ok: true, code: 'ended' }, false],
  ]) {
    const { provider } = boot({ endSession: async () => result }, { last: lastWith('Spike') });
    tabsOpen(claudeTab('Spike'));
    await provider.endSession(A, false, archive);
    assert.deepEqual(vscode.__closedTabs, [], JSON.stringify(result) + ' archive=' + archive);
  }
});

test('two Claude Code tabs that carry the title (Claude Code pads the second): neither is closed, and the log says why', async () => {
  const { provider } = boot({ endSession: async () => ({ ok: true, code: 'ended', archived: true }) }, { last: lastWith('Spike') });
  tabsOpen(claudeTab('Spike'), claudeTab('Spike '));
  await provider.endSession(A, false, true);
  assert.deepEqual(vscode.__closedTabs, []);
  assert.ok(logged(/2 Claude Code tabs carry its title; left open/));
});

test('a title over 200 code points matches the label Claude Code cuts from it, counted in code points, not UTF-16 units', async () => {
  const title = '🦊'.repeat(150) + 'x'.repeat(100);
  const { provider } = boot({ endSession: async () => ({ ok: true, code: 'ended', archived: true }) }, { last: lastWith(title) });
  const [cut] = tabsOpen(claudeTab(Array.from(title).slice(0, 200).join('')), claudeTab(title.slice(0, 200)));
  await provider.endSession(A, false, true);
  assert.deepEqual(vscode.__closedTabs, [cut]);
});

test('archiving an ended session closes its tab too', async () => {
  const { provider, posted } = boot({ archivePast: async () => ({ ok: true }) }, { last: lastWith('Spike', [{ sessionId: B, title: 'Old run', status: 'ended', window: W1 }]) });
  const [old] = tabsOpen(claudeTab('Old run'), claudeTab('Spike'));
  await provider.archivePast(B);
  assert.deepEqual(vscode.__closedTabs, [old]);
  assert.equal(posted.filter((m) => m.type === 'archivePastResult').pop().ok, true);
});

test('a tab close that fails is logged; the archive still reports success', async () => {
  const { provider, posted } = boot({ endSession: async () => ({ ok: true, code: 'ended', archived: true }) }, { last: lastWith('Spike') });
  tabsOpen(claudeTab('Spike'));
  vscode.__tabCloseError = 'the tab is busy';
  await provider.endSession(A, false, true);
  assert.equal(posted.filter((m) => m.type === 'endResult').pop().ok, true);
  assert.ok(vscode.__log.some(([lvl, m]) => lvl === 'warn' && /the tab is busy/.test(m)));
});

test('the poll: a session archived on the board since the previous poll loses its tab in this window; nothing on this window\'s first poll, nothing for one archived before it', async () => {
  let archived = new Set([B]);
  let rows = [{ sessionId: A, pid: 100, title: 'Spike', status: 'idle', window: W1, archived: false }];
  const snap = () => ({ sessions: JSON.parse(JSON.stringify(rows)), ended: [{ sessionId: B, title: 'Old run', status: 'ended', window: W1 }], order: { show: 'auto' }, limits: {}, usage: null });
  const { provider } = boot(Object.assign({ snapshot: async () => snap(), readArchivedStrict: () => (archived ? new Set(archived) : null) }, quiet), { noSnapshot: true });
  provider.stopped = false;
  provider.schedule = () => {};
  const [old, spike] = tabsOpen(claudeTab('Old run'), claudeTab('Spike'));
  await provider.refresh();
  assert.deepEqual(vscode.__closedTabs, [], 'the first poll only takes note');
  archived = new Set([A, B]);
  rows = [];                                   // archived and ended from another window or the browser page: gone from this poll's rows
  await provider.refresh();
  assert.deepEqual(vscode.__closedTabs, [spike], 'its title comes from the poll before');
  await provider.refresh();
  assert.deepEqual(vscode.__closedTabs, [spike], 'once');
  assert.ok(vscode.__tabGroups[0].tabs.includes(old), 'archived before this window looked: left alone');
});

test('the poll: a failed read of the archive folder is no knowledge; the next good read closes only what was archived since the last good one', async () => {
  let archived = new Set([B]);
  const snap = () => ({ sessions: [{ sessionId: A, pid: 100, title: 'Spike', status: 'idle', window: W1, archived: false }], ended: [{ sessionId: B, title: 'Old run', status: 'ended', window: W1 }], order: { show: 'auto' }, limits: {}, usage: null });
  const { provider } = boot(Object.assign({ snapshot: async () => snap(), readArchivedStrict: () => (archived ? new Set(archived) : null) }, quiet), { noSnapshot: true });
  provider.stopped = false;
  provider.schedule = () => {};
  const [old, spike] = tabsOpen(claudeTab('Old run'), claudeTab('Spike'));
  await provider.refresh();
  archived = null;                             // EBUSY: the folder could not be read
  await provider.refresh();
  archived = new Set([A, B]);
  await provider.refresh();
  assert.deepEqual(vscode.__closedTabs, [spike], 'B was archived before the failed read: its tab stays');
  assert.ok(vscode.__tabGroups[0].tabs.includes(old));
});

test('a session of another window archived from this one closes no tab here, even a tab with its title: that window closes its own', async () => {
  const { provider, posted } = boot({ endSession: async () => ({ ok: true, code: 'ended', archived: true }) }, { last: lastWith('Spike', [], W2) });
  tabsOpen(claudeTab('Spike'));
  await provider.endSession(A, false, true);
  assert.equal(posted.filter((m) => m.type === 'endResult').pop().ok, true);
  assert.deepEqual(vscode.__closedTabs, [], 'the tab here belongs to another session with the same title');
});

test('the poll: a session of another window, newly archived, closes no tab in this window', async () => {
  let archived = new Set();
  const snap = () => ({ sessions: [{ sessionId: A, pid: 100, title: 'Spike', status: 'idle', window: W2, archived: false }], ended: [], order: { show: 'auto' }, limits: {}, usage: null });
  const { provider } = boot(Object.assign({ snapshot: async () => snap(), readArchivedStrict: () => new Set(archived) }, quiet), { noSnapshot: true });
  provider.stopped = false;
  provider.schedule = () => {};
  tabsOpen(claudeTab('Spike'));
  await provider.refresh();
  archived = new Set([A]);
  await provider.refresh();
  assert.deepEqual(vscode.__closedTabs, [], 'window 2 closes its own tab');
});

test('an ended session\'s tab can be open in any window: archiving it closes that tab here, also when its folder belongs to another window', async () => {
  const { provider } = boot({ archivePast: async () => ({ ok: true }) }, { last: lastWith('Spike', [{ sessionId: B, title: 'Old run', status: 'ended', live: false, window: W2 }]) });
  const [old] = tabsOpen(claudeTab('Old run'), claudeTab('Spike'));
  await provider.archivePast(B);
  assert.deepEqual(vscode.__closedTabs, [old]);
});

test('an ended session\'s tab stays when a running session of this window carries the same title: that tab may be the running one\'s', async () => {
  const { provider } = boot({ archivePast: async () => ({ ok: true }) }, { last: lastWith('Spike', [{ sessionId: B, title: 'Spike', status: 'ended', live: false, window: W2 }]) });
  tabsOpen(claudeTab('Spike'));
  await provider.archivePast(B);
  assert.deepEqual(vscode.__closedTabs, []);
});

test('a running session\'s tab stays when another running session of this window carries the same title: the one tab may be the other one\'s (a session started in a terminal has none)', async () => {
  const last = { thisWindowId: 1, sessions: [
    { sessionId: A, pid: 100, title: 'Spike', status: 'idle', cwd: 'C:\\x', window: W1, archived: false },
    { sessionId: B, pid: 200, title: 'Spike', status: 'idle', cwd: 'C:\\x', window: W1, archived: false },
  ], ended: [], limits: {}, usage: null };
  const { provider, posted } = boot({ endSession: async () => ({ ok: true, code: 'ended', archived: true }) }, { last });
  tabsOpen(claudeTab('Spike'));
  await provider.endSession(A, false, true);
  assert.equal(posted.filter((m) => m.type === 'endResult').pop().ok, true);
  assert.deepEqual(vscode.__closedTabs, [], 'the tab may be B\'s');
});

test('a session\'s tab stays when a session of this window archived in Claude Code carries the same title: its tab may still be open', async () => {
  const last = lastWith('Spike');
  last.archivedEnded = [{ sessionId: B, title: 'Spike', status: 'ended', live: false, archived: true, window: W1 }];
  const { provider } = boot({ endSession: async () => ({ ok: true, code: 'ended', archived: true }) }, { last });
  tabsOpen(claudeTab('Spike'));
  await provider.endSession(A, false, true);
  assert.deepEqual(vscode.__closedTabs, []);
});

test('a session\'s tab stays when a session archived in Claude Code carries its title though the view leaves that one out (auto): the guard asks for those at the close', async () => {
  const twin = { sessionId: B, title: 'Spike', status: 'ended', live: false, archived: true, archivedBy: 'claude-code', window: W1 };
  const asked = [];
  const { provider } = boot({ endSession: async () => ({ ok: true, code: 'ended', archived: true }), claudeArchivedRows: (live) => { asked.push([...live]); return [twin]; } }, { last: lastWith('Spike') });
  tabsOpen(claudeTab('Spike'));
  await provider.endSession(A, false, true);
  assert.deepEqual(vscode.__closedTabs, [], 'the one tab may be B\'s');
  assert.deepEqual(asked, [[A]], 'asked once, with the running sessions');
  const other = boot({ endSession: async () => ({ ok: true, code: 'ended', archived: true }), claudeArchivedRows: () => [Object.assign({}, twin, { title: 'Something else' })] }, { last: lastWith('Spike') });
  const [spike] = tabsOpen(claudeTab('Spike'));
  await other.provider.endSession(A, false, true);
  assert.deepEqual(vscode.__closedTabs, [spike], 'an archived session with another title is no reason to keep it');
});

test('the poll: a session newly archived on the board keeps its tab when a session archived in Claude Code carries its title', async () => {
  let archived = new Set();
  const snap = () => ({ sessions: [{ sessionId: A, pid: 100, title: 'Spike', status: 'idle', window: W1, archived: false }], ended: [], order: { show: 'auto' }, limits: {}, usage: null });
  const twin = { sessionId: B, title: 'Spike', status: 'ended', live: false, archived: true, archivedBy: 'claude-code', window: W1 };
  const { provider } = boot(Object.assign({ snapshot: async () => snap(), readArchivedStrict: () => new Set(archived), claudeArchivedRows: () => [twin] }, quiet), { noSnapshot: true });
  provider.stopped = false;
  provider.schedule = () => {};
  tabsOpen(claudeTab('Spike'));
  await provider.refresh();
  archived = new Set([A]);
  await provider.refresh();
  assert.deepEqual(vscode.__closedTabs, []);
});

test('when the sessions archived in Claude Code cannot be read, the tab stays open and the log says why, whether the read answers nothing or throws', async () => {
  for (const claudeArchivedRows of [() => null, () => { throw new Error('EBUSY: state.vscdb'); }]) {
    const { provider, posted } = boot({ endSession: async () => ({ ok: true, code: 'ended', archived: true }), claudeArchivedRows }, { last: lastWith('Spike') });
    tabsOpen(claudeTab('Spike'));
    await provider.endSession(A, false, true);
    assert.equal(posted.filter((m) => m.type === 'endResult').pop().ok, true, 'the archive itself worked');
    assert.deepEqual(vscode.__closedTabs, [], 'left open: another session with that title might hold it');
    assert.ok(logged(/archive 1111.*archived in Claude Code could not be read.*left open/), JSON.stringify(vscode.__log.slice(-2)));
  }
});

test('an ended session of another window with the same title keeps the tab too: an ended session\'s tab can be open in any window', async () => {
  const last = lastWith('Spike', [{ sessionId: B, title: 'Spike', status: 'ended', live: false, window: W2 }]);
  const { provider } = boot({ endSession: async () => ({ ok: true, code: 'ended', archived: true }), claudeArchivedRows: () => [] }, { last });
  tabsOpen(claudeTab('Spike'));
  await provider.endSession(A, false, true);
  assert.deepEqual(vscode.__closedTabs, [], 'the one tab may be B\'s, open here though its folder is window 2\'s');
});

test('the poll reads the sessions archived in Claude Code once, however many sessions it finds newly archived', async () => {
  let archived = new Set();
  const C = '33333333-4444-4555-8666-777777777777';
  const snap = () => ({ sessions: [{ sessionId: A, pid: 100, title: 'Spike', status: 'idle', window: W1, archived: false }, { sessionId: C, pid: 300, title: 'Other', status: 'idle', window: W1, archived: false }], ended: [], order: { show: 'auto' }, limits: {}, usage: null });
  let reads = 0;
  const { provider } = boot(Object.assign({ snapshot: async () => snap(), readArchivedStrict: () => new Set(archived), claudeArchivedRows: () => { reads += 1; return []; } }, quiet), { noSnapshot: true });
  provider.stopped = false;
  provider.schedule = () => {};
  tabsOpen(claudeTab('Spike'), claudeTab('Other'));
  await provider.refresh();
  archived = new Set([A, C]);
  await provider.refresh();
  assert.equal(vscode.__closedTabs.length, 2, 'both tabs closed');
  assert.equal(reads, 1, 'one read for the poll');
});

test('the poll: an ended session archived elsewhere loses its tab in the window that holds it, whichever window its folder belongs to', async () => {
  let archived = new Set();
  const snap = () => ({ sessions: [], ended: archived.has(B) ? [] : [{ sessionId: B, title: 'Old run', status: 'ended', live: false, window: W2 }], order: { show: 'auto' }, limits: {}, usage: null });
  const { provider } = boot(Object.assign({ snapshot: async () => snap(), readArchivedStrict: () => new Set(archived) }, quiet), { noSnapshot: true });
  provider.stopped = false;
  provider.schedule = () => {};
  const [old] = tabsOpen(claudeTab('Old run'));
  await provider.refresh();
  archived = new Set([B]);
  await provider.refresh();
  assert.deepEqual(vscode.__closedTabs, [old]);
});
