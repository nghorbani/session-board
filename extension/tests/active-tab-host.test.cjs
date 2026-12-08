'use strict';
/*
 * The session you are in: the board highlights the row of the Claude Code tab you are in, as
 * Claude Code's own list does. The host names it in an activeSession message after every
 * snapshot and on every change of tabs: the active tab when it is Claude Code's, else the Claude
 * Code tab you were last in while it stays open. The tab is matched by its title among this
 * window's sessions (Claude Code labels its tabs with the title, cut to 200 code points); two
 * sessions with that title, or two such tabs, name none. The host is booted by tests/shim/host.cjs.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { boot, vscode } = require('./shim/host.cjs');

const A = '11111111-2222-4333-8444-555555555555';
const B = '22222222-3333-4444-8555-666666666666';
const C = '33333333-4444-4555-8666-777777777777';
const claudeTab = (label) => ({ label, input: new vscode.TabInputWebview('mainThreadWebview-claudeVSCodePanel') });
const textTab = (label) => ({ label, input: new vscode.TabInputText({ fsPath: 'C:\\x\\' + label }) });
const rowOf = (sessionId, title, windowId) => ({ sessionId, pid: 100, title, status: 'idle', window: { id: windowId, label: 'w' + windowId }, archived: false });
const lastActive = (posted) => { const m = posted.filter((x) => x.type === 'activeSession').pop(); return m ? m.sessionId : undefined; };

test('the Claude Code tab you are in names its session after a snapshot and on a tab change; a file tab keeps the last one while its tab is open', () => {
  const last = { thisWindowId: 1, sessions: [rowOf(A, 'Spike', 1), rowOf(B, 'Other', 1), rowOf(C, 'Spike', 2)], ended: [], limits: {}, usage: null };
  const { provider, posted } = boot({}, { last });
  const spike = claudeTab('Spike'), other = claudeTab('Other'), file = textTab('notes.md');
  const group = { tabs: [spike, other, file], activeTab: spike };
  vscode.__tabGroups.push(group);
  provider.push();
  assert.equal(lastActive(posted), A, 'after the snapshot; the session of another window with that title is not counted');
  group.activeTab = other;
  vscode.__fireTabs();
  assert.equal(lastActive(posted), B, 'on the tab change');
  group.activeTab = file;
  vscode.__fireTabs();
  assert.equal(lastActive(posted), B, 'a file in front: the session you were last in stays');
  group.tabs.splice(group.tabs.indexOf(other), 1);
  vscode.__fireTabs();
  assert.equal(lastActive(posted), null, 'its tab closed: none');
});

test('two sessions of this window with one title, two Claude Code tabs with one title, or a title no session here has: none is named', () => {
  for (const [rows, labels, active] of [
    [[rowOf(A, 'Spike', 1), rowOf(B, 'Spike', 1)], ['Spike'], 'Spike'],
    [[rowOf(A, 'Spike', 1)], ['Spike', 'Spike '], 'Spike '],
    [[rowOf(A, 'Spike', 1)], ['Claude Code'], 'Claude Code'],
  ]) {
    const { provider, posted } = boot({}, { last: { thisWindowId: 1, sessions: rows, ended: [], limits: {}, usage: null } });
    const tabs = labels.map(claudeTab);
    vscode.__tabGroups.push({ tabs, activeTab: tabs[labels.indexOf(active)] });
    provider.push();
    assert.equal(lastActive(posted), undefined, 'nothing to say to a page that highlights none: ' + JSON.stringify(labels) + ' with ' + rows.map((r) => r.title).join(', '));
  }
});

test('an ended session whose tab is still open is named too, by a title cut to 200 code points', () => {
  const title = '🦊'.repeat(201);
  const { provider, posted } = boot({}, { last: { thisWindowId: 1, sessions: [], ended: [Object.assign(rowOf(A, title, 1), { status: 'ended', live: false })], limits: {}, usage: null } });
  const tab = claudeTab(Array.from(title).slice(0, 200).join(''));
  vscode.__tabGroups.push({ tabs: [tab], activeTab: tab });
  provider.push();
  assert.equal(lastActive(posted), A);
});

test('a session archived in Claude Code whose tab is still open is named; one that shares its title with a running session names none (the tab may be either\'s)', () => {
  const archivedRow = Object.assign(rowOf(A, 'Old spike', 1), { status: 'ended', live: false, archived: true });
  const { provider, posted } = boot({}, { last: { thisWindowId: 1, sessions: [], ended: [], archivedEnded: [archivedRow], limits: {}, usage: null } });
  const tab = claudeTab('Old spike');
  vscode.__tabGroups.push({ tabs: [tab], activeTab: tab });
  provider.push();
  assert.equal(lastActive(posted), A, 'the archived row is on the board too');
  const twin = boot({}, { last: { thisWindowId: 1, sessions: [rowOf(B, 'Spike', 1)], ended: [], archivedEnded: [Object.assign(rowOf(A, 'Spike', 1), { status: 'ended', live: false, archived: true })], limits: {}, usage: null } });
  const t2 = claudeTab('Spike');
  vscode.__tabGroups.push({ tabs: [t2], activeTab: t2 });
  twin.provider.push();
  assert.equal(lastActive(twin.posted), undefined, 'two rows with that title: none');
});

test('a page that asks for a snapshot while it shows a session is told when that tab closes during the wait (a failed group change asks again)', async () => {
  const last = { thisWindowId: 1, sessions: [rowOf(A, 'Spike', 1)], ended: [], limits: {}, usage: null };
  let release;
  const gate = new Promise((r) => { release = r; });
  const { provider, posted } = boot({ snapshot: async () => { await gate; return JSON.parse(JSON.stringify(last)); }, windowIdForExthost: () => 1, refreshUsageIfStale: () => null }, { last: JSON.parse(JSON.stringify(last)) });
  provider.schedule = () => {};
  const tab = claudeTab('Spike');
  const group = { tabs: [tab], activeTab: tab };
  vscode.__tabGroups.push(group);
  provider.push();
  assert.equal(lastActive(posted), A);
  const asked = provider.onMessage({ type: 'refresh' });
  group.tabs.length = 0;
  group.activeTab = undefined;
  vscode.__fireTabs();                         // its tab closes while the snapshot is read
  release();
  await asked;
  assert.equal(lastActive(posted), null, 'the page no longer shows A as the session you are in');
});

test('the message goes only when the session changes, and again to a page that asks for a snapshot (it has just loaded)', async () => {
  const last = { thisWindowId: 1, sessions: [rowOf(A, 'Spike', 1)], ended: [], limits: {}, usage: null };
  const { provider, posted } = boot({ snapshot: async () => JSON.parse(JSON.stringify(last)), windowIdForExthost: () => 1, refreshUsageIfStale: () => null }, { last: JSON.parse(JSON.stringify(last)) });
  const tab = claudeTab('Spike');
  vscode.__tabGroups.push({ tabs: [tab], activeTab: tab });
  provider.push();
  provider.push();
  vscode.__fireTabs();
  assert.equal(posted.filter((m) => m.type === 'activeSession').length, 1, 'once while it stays the same');
  await provider.onMessage({ type: 'refresh' });
  assert.deepEqual(posted.filter((m) => m.type === 'activeSession').map((m) => m.sessionId), [A, A], 'told again after the page asked');
});
