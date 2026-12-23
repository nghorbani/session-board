'use strict';
/*
 * activate() points core.cjs at the Claude Code binary inside the installed Claude Code
 * extension, so the board needs no `claude` on PATH. Booted by tests/shim/host.cjs.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { boot, cleanup, vscode, core, tmp } = require('./shim/host.cjs');

test.after(cleanup);

const extensionPath = path.join(tmp, 'anthropic.claude-code-2.1.357');
const binary = path.join(extensionPath, 'resources', 'native-binary', core.IS_WINDOWS ? 'claude.exe' : 'claude');

test('the binary of the installed Claude Code extension is used, and the log names it', () => {
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  fs.writeFileSync(binary, '');
  const { provider } = boot();
  assert.equal(core.claudeCommand(), 'claude', 'no Claude Code extension yet');
  vscode.__extensions['anthropic.claude-code'] = { extensionPath, packageJSON: { version: '2.1.357' } };
  assert.equal(core.claudeCommand(), binary, 'an extension installed later is found without a reload');
  provider.logClaudeCommand();
  assert.ok(vscode.__log.some(([lvl, m]) => lvl === 'info' && m.includes(binary) && m.includes('2.1.357')), JSON.stringify(vscode.__log));
});

test('the folder of a running window is gone after an update, or the window is a remote one: the list of installed extensions leads to the binary', () => {
  const newer = path.join(tmp, 'extensions', 'anthropic.claude-code-2.1.358');
  const newBinary = binary.replace(extensionPath, newer);
  const list = path.join(tmp, 'extensions', 'extensions.json');
  fs.mkdirSync(path.dirname(newBinary), { recursive: true });
  fs.writeFileSync(newBinary, '');
  fs.writeFileSync(list, JSON.stringify([{ identifier: { id: 'other.one' }, relativeLocation: 'other.one-1.0.0' }, { identifier: { id: 'Anthropic.claude-code' }, relativeLocation: path.basename(newer) }]));
  try {
    boot();
    assert.equal(core.claudeCommand(), newBinary, 'a remote window: getExtension does not know the local extension');
    vscode.__extensions['anthropic.claude-code'] = { extensionPath: path.join(tmp, 'anthropic.claude-code-removed'), packageJSON: { version: '2.1.357' } };
    assert.equal(core.claudeCommand(), newBinary, 'the window still names the folder that is gone');
    vscode.__extensions['anthropic.claude-code'] = { extensionPath, packageJSON: { version: '2.1.357' } };
    assert.equal(core.claudeCommand(), binary, 'the window\'s own version while it is there');
  } finally { fs.rmSync(list); }
});

test('the log names the binary again when another one is used, and only then', async () => {
  const { provider } = boot({ refreshUsageIfStale: () => null });   // no real usage probe
  const lines = () => vscode.__log.filter(([, m]) => /^running (claude|the Claude Code)/.test(m)).map(([, m]) => m);
  assert.equal(lines().length, 1);
  provider.stopped = false;
  await provider.refresh();
  assert.equal(lines().length, 1);
  vscode.__extensions['anthropic.claude-code'] = { extensionPath, packageJSON: { version: '2.1.357' } };
  await provider.refresh();
  await provider.refresh();
  provider.stop();
  assert.equal(lines().length, 2);
  assert.ok(lines()[1].includes(binary), lines()[1]);
});

test('without the extension, or with one that ships no binary, claude comes from PATH', () => {
  boot();
  assert.equal(core.claudeCommand(), 'claude');
  assert.ok(vscode.__log.some(([lvl, m]) => lvl === 'info' && /claude from PATH/.test(m)), JSON.stringify(vscode.__log));
  vscode.__extensions['anthropic.claude-code'] = { extensionPath: path.join(tmp, 'older'), packageJSON: { version: '2.0.0' } };
  assert.equal(core.claudeCommand(), 'claude');
  vscode.__extensions['anthropic.claude-code'] = { packageJSON: { version: '2.0.0' } };
  assert.equal(core.claudeCommand(), 'claude');
});
