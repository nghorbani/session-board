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

test('without the extension, or with one that ships no binary, claude comes from PATH', () => {
  boot();
  assert.equal(core.claudeCommand(), 'claude');
  assert.ok(vscode.__log.some(([lvl, m]) => lvl === 'info' && /claude from PATH/.test(m)), JSON.stringify(vscode.__log));
  vscode.__extensions['anthropic.claude-code'] = { extensionPath: path.join(tmp, 'older'), packageJSON: { version: '2.0.0' } };
  assert.equal(core.claudeCommand(), 'claude');
  vscode.__extensions['anthropic.claude-code'] = { packageJSON: { version: '2.0.0' } };
  assert.equal(core.claudeCommand(), 'claude');
});
