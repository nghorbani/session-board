'use strict';
/*
 * Recycle context, the hook side: recycle-hook.cjs run the way Claude Code runs it, as a process
 * with the event's JSON on stdin, over a temp data folder and a temp project folder. What it tells
 * the session is its stderr with exit code 2, what it hands the fresh context is its stdout.
 *
 *   board.click(pid) ──▶ requests/<id>.json ──▶ hook(event, input) ──▶ { code, err, out }
 *
 * The hook waits for the session's own ConfigChange hook to see each limit it writes; `answer`
 * plays that part here: it watches the settings file and runs the ConfigChange hook on a change.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const HOOK = path.join(__dirname, '..', 'recycle-hook.cjs');
const hookApi = require('../recycle-hook.cjs');
const { VAR, LOW, BEGIN, END } = hookApi;
const A = '11111111-2222-4333-8444-555555555555';
const B = '66666666-7777-4888-9999-000000000000';
const DEAD = 999999;                                 // no process has this id
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BODY = '## Goal\nShip the parser.\n## Decisions\nKeep the old format.\n## State\nTwo of four steps are done and checked.\n## Steps left\n1. Step three.\n2. Step four.';
const message = (body) => 'Paused.\n\n' + BEGIN + '\n' + body + '\n' + END;

/** A temp world: the hook copied into its data folder, as the board installs it, and a project folder. */
function world(t, local) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-recycle-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const root = path.join(dir, 'recycle'), project = path.join(dir, 'project');
  fs.mkdirSync(path.join(project, '.claude'), { recursive: true });
  fs.mkdirSync(root, { recursive: true });
  fs.copyFileSync(HOOK, path.join(root, 'hook.cjs'));
  const localFile = path.join(project, '.claude', 'settings.local.json');
  if (local !== undefined) fs.writeFileSync(localFile, typeof local === 'string' ? local : JSON.stringify(local, null, 2) + '\n');
  const store = hookApi.createStore(root, { patience: 0 });
  const w = { dir, root, project, localFile, store };
  w.read = () => { try { return fs.readFileSync(localFile, 'utf8'); } catch (_) { return null; } };
  w.limit = () => { try { return JSON.parse(w.read()).env[VAR]; } catch (_) { return undefined; } };
  w.click = (id, pid) => store.createRequest(id || A, { pid: pid || process.pid });
  w.phase = (id) => { const r = store.readRequest(id || A); return r && r.phase; };
  w.reason = (id) => store.readRequest(id || A).reason;
  /** One hook run. `env` is the session's own limit variable: undefined is none. */
  w.hook = (event, input, opts) => new Promise((resolve) => {
    const o = opts || {};
    const env = Object.assign({}, process.env, { CLAUDE_PROJECT_DIR: o.project || project, CLAUDE_CONFIG_DIR: path.join(dir, 'claude') });
    delete env[VAR];
    if (o.env !== undefined) env[VAR] = o.env;
    const p = spawn(process.execPath, [path.join(root, 'hook.cjs')], { env });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => resolve({ code, out, err }));
    p.stdin.end(o.raw !== undefined ? o.raw : JSON.stringify(Object.assign({ session_id: A, cwd: project, hook_event_name: event }, input)));
  });
  /** Claude Code's part while a hook waits: every change of the settings file runs the session's ConfigChange hook. */
  w.answer = async (during, id) => {
    let on = true, last = w.read(), env;
    const seen = [];
    const loop = (async () => {
      while (on) {
        const now = w.read();
        if (now !== last) {
          last = now;
          seen.push(w.limit());
          const r = await w.hook('ConfigChange', { session_id: id || A, source: 'local_settings', file_path: localFile }, { env });
          if (r.code === 0 && w.limit() !== undefined) env = w.limit();
        }
        await sleep(25);
      }
    })();
    const result = await during(() => env);
    on = false;
    await loop;
    return Object.assign(result || {}, { limits: seen, env });
  };
  /** Click to lowered limit, in one go. */
  w.toCompacting = async (id, input) => {
    w.click(id);
    await w.hook('FileChanged', { session_id: id || A, file_path: store.requestFile(id || A), event: 'add' });
    return w.answer(() => w.hook('Stop', Object.assign({ session_id: id || A, last_assistant_message: message(BODY) }, input)), id);
  };
  return w;
}

test('session start: names the request file to watch and leaves the mark that this session listens', async (t) => {
  const w = world(t);
  const before = Date.now();
  const r = await w.hook('SessionStart', { source: 'startup' });
  assert.equal(r.code, 0);
  assert.deepEqual(JSON.parse(r.out), { hookSpecificOutput: { hookEventName: 'SessionStart', watchPaths: [w.store.requestFile(A)] } });
  assert.ok(w.store.listeningSince(A) >= before);
  assert.equal(w.store.listeningSince(B), null);
  assert.ok(fs.statSync(path.dirname(w.store.requestFile(A))).isDirectory(), 'the watched folder exists before the watch starts, or the click is never seen');
});

test('a folder change: the hook names the request file again, for the change drops the watch the start had set', async (t) => {
  const w = world(t);
  await w.hook('SessionStart', { source: 'startup' });
  const started = w.store.listeningSince(A);
  await sleep(5);
  const r = await w.hook('CwdChanged', { cwd: path.join(w.project, 'sub'), old_cwd: w.project, new_cwd: path.join(w.project, 'sub') });
  assert.equal(r.code, 0);
  assert.deepEqual(JSON.parse(r.out), { hookSpecificOutput: { hookEventName: 'CwdChanged', watchPaths: [w.store.requestFile(A)] } });
  assert.ok(w.store.listeningSince(A) > started, 'the mark is renewed');
  assert.ok(fs.statSync(path.dirname(w.store.requestFile(A))).isDirectory());
  w.click();
  const again = await w.hook('CwdChanged', { old_cwd: path.join(w.project, 'sub'), new_cwd: w.project });
  assert.deepEqual([again.code, w.phase()], [0, 'requested'], 'a request that waits is left to the end of the turn');
});

test('a mark of a hook without the folder change event counts as none: nobody knows whether its watch is still there', (t) => {
  const w = world(t);
  const file = path.join(w.root, 'listening', A + '.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ at: Date.now() }));   // as version 1 wrote it
  assert.equal(w.store.listeningSince(A), null);
  w.store.markListening(A);
  assert.ok(w.store.listeningSince(A) > 0);
});

test('a click reaches the session once: the save text goes out with exit 2, the second event of the same click says nothing', async (t) => {
  const w = world(t);
  assert.equal(w.click().ok, true);
  const both = await Promise.all([0, 1].map(() => w.hook('FileChanged', { file_path: w.store.requestFile(A), event: 'add' })));
  assert.deepEqual(both.map((r) => r.code).sort(), [0, 2]);
  const told = both.find((r) => r.code === 2);
  assert.ok(told.err.includes(BEGIN) && told.err.includes(END) && /start no further step/i.test(told.err));
  assert.ok(told.err.length < 10000, 'Claude Code cuts a hook text at 10,000 characters');
  assert.equal(w.phase(), 'saving');
  assert.deepEqual(w.click(), { ok: false, code: 'busy' }, 'a second click while it runs is refused');
});

test('a session without the watch takes the request when its turn ends', async (t) => {
  const w = world(t);
  w.click();
  const r = await w.hook('Stop', { last_assistant_message: 'Done.' });
  assert.equal(r.code, 2);
  assert.ok(r.err.includes(BEGIN));
  assert.equal(w.phase(), 'saving');
});

test('another file, another session and a subagent leave a request alone', async (t) => {
  const w = world(t);
  w.click();
  assert.equal((await w.hook('FileChanged', { file_path: path.join(w.project, 'x.json') })).code, 0);
  assert.equal((await w.hook('FileChanged', { session_id: B, file_path: w.store.requestFile(A) })).code, 0);
  assert.equal((await w.hook('Stop', { agent_id: 'agent-1', last_assistant_message: message(BODY) })).code, 0);
  assert.equal(w.phase(), 'requested');
});

test('the full cycle: checkpoint saved, limit down, up again at the compact, key gone, checkpoint in the fresh context', async (t) => {
  const w = world(t);
  const stop = await w.toCompacting(A, { background_tasks: [{ id: 'b1', description: 'npm run watch' }] });
  assert.equal(stop.code, 2, stop.err);
  assert.equal(w.phase(), 'compacting');
  assert.equal(w.limit(), LOW);
  const file = w.store.readRequest(A).checkpoint;
  const saved = fs.readFileSync(file, 'utf8');
  assert.ok(saved.startsWith(BODY), 'the text between the markers, nothing around it');
  assert.ok(saved.includes(w.project) && saved.includes('npm run watch'), 'with the folder and what still runs in the background');

  const pre = await w.answer(() => w.hook('PreCompact', { trigger: 'auto' }, { env: LOW }));
  assert.equal(pre.code, 0);
  assert.deepEqual(pre.limits, ['auto'], 'back at once, before the compact runs');

  const start = await w.hook('SessionStart', { source: 'compact' }, { env: 'auto' });
  const out = JSON.parse(start.out).hookSpecificOutput;
  assert.ok(out.additionalContext.includes(BODY));
  assert.ok(/first step left/.test(out.additionalContext));
  assert.equal(w.phase(), 'done');
  assert.equal(w.read(), null, 'the file did not exist before, so it is gone');
  assert.deepEqual(fs.readdirSync(path.join(w.root, 'locks')), []);
  assert.equal(w.click().ok, true, 'and the session can be recycled again');
});

test('the project folder counts, not the folder the session has moved to', async (t) => {
  const w = world(t);
  const sub = path.join(w.project, 'sub');
  fs.mkdirSync(sub);
  await w.toCompacting(A, { cwd: sub });
  assert.equal(w.limit(), LOW);
  assert.equal(fs.existsSync(path.join(sub, '.claude')), false);
});

for (const [name, text] of [
  ['two spaces', JSON.stringify({ permissions: { allow: ['Bash(ls)'] }, env: { KEEP: '1' } }, null, 2) + '\n'],
  ['tabs, CRLF, no end of line', JSON.stringify({ a: { b: [1, 2] } }, null, '\t').replace(/\n/g, '\r\n')],
  ['a limit set to auto', JSON.stringify({ env: { [VAR]: 'auto' } }, null, 2) + '\n'],
  ['a limit set to nothing', JSON.stringify({ env: { [VAR]: '' } }, null, 2) + '\n'],
  ['a limit of its own', JSON.stringify({ env: { [VAR]: '500000', KEEP: '1' } }, null, 2) + '\n'],
]) {
  test('the settings file is byte for byte the same afterwards: ' + name, async (t) => {
    const w = world(t, text);
    const own = /500000/.test(text) ? '500000' : undefined;
    w.click();
    await w.hook('FileChanged', { file_path: w.store.requestFile(A) });
    await w.answer(() => w.hook('Stop', { last_assistant_message: message(BODY) }, { env: own }));
    assert.equal(w.limit(), LOW);
    const pre = await w.answer(() => w.hook('PreCompact', { trigger: 'auto' }, { env: LOW }));
    assert.deepEqual(pre.limits, [own || 'auto'], 'what was in force before');
    await w.hook('SessionStart', { source: 'compact' }, { env: own || 'auto' });
    assert.equal(w.read(), text);
  });
}

test('a linked settings file stays a link, and two projects that share it share the lock', async (t) => {
  const w = world(t);
  const shared = path.join(w.dir, 'shared.json');
  const text = JSON.stringify({ env: { KEEP: '1' } }, null, 2) + '\n';
  fs.writeFileSync(shared, text);
  try { fs.symlinkSync(shared, w.localFile, 'file'); } catch (e) { if (e.code === 'EPERM') return t.skip('this Windows account may not make links'); throw e; }
  w.click();
  await w.hook('FileChanged', { file_path: w.store.requestFile(A) });
  await w.answer(() => w.hook('Stop', { last_assistant_message: message(BODY) }));
  assert.equal(w.limit(), LOW);
  assert.equal(w.store.readLock(shared).sessionId, A);
  await w.answer(() => w.hook('PreCompact', { trigger: 'auto' }, { env: LOW }));
  await w.hook('SessionStart', { source: 'compact' }, { env: 'auto' });
  assert.ok(fs.lstatSync(w.localFile).isSymbolicLink());
  assert.equal(fs.readFileSync(shared, 'utf8'), text);
});

test('a checkpoint of the asked length always comes back as text, however many files are changed', async (t) => {
  const w = world(t);
  const git = (...a) => require('child_process').execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: w.project, stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(w.project, 'a.txt'), 'one');
  git('add', '.');
  git('commit', '-qm', 'x');
  fs.writeFileSync(path.join(w.project, 'a.txt'), 'two');
  for (let i = 0; i < 25; i++) fs.writeFileSync(path.join(w.project, 'long-name-'.repeat(12) + i + '.txt'), '');
  const body = BODY + '\n' + 'detail '.repeat(970);
  await w.toCompacting(A, { last_assistant_message: message(body), background_tasks: Array.from({ length: 10 }, () => ({ description: 'x'.repeat(500) })) });
  const saved = fs.readFileSync(w.store.readRequest(A).checkpoint, 'utf8');
  assert.ok(saved.includes('\n M a.txt\n'), 'the first line of git status keeps its leading space: changed, not staged');
  await w.answer(() => w.hook('PreCompact', { trigger: 'auto' }, { env: LOW }));
  const ctx = JSON.parse((await w.hook('SessionStart', { source: 'compact' }, { env: 'auto' })).out).hookSpecificOutput.additionalContext;
  assert.ok(ctx.includes(body.trim()), 'no file to read, so no question for a permission');
  assert.ok(ctx.length < 10000, String(ctx.length));
});

test('a git status that does not answer: the checkpoint says the changes are unknown, never that there are none', async (t) => {
  const w = world(t);
  const git = (...a) => require('child_process').execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: w.project, stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(w.project, 'a.txt'), 'one');
  git('add', '.');
  git('commit', '-qm', 'x');
  fs.writeFileSync(path.join(w.project, 'a.txt'), 'two');
  fs.writeFileSync(path.join(w.project, '.git', 'index'), 'not an index');   // rev-parse still answers, status fails
  await w.toCompacting(A, { last_assistant_message: message(BODY) });
  const saved = fs.readFileSync(w.store.readRequest(A).checkpoint, 'utf8');
  assert.match(saved, /^Branch: main at [0-9a-f]{7,}$/m);
  assert.match(saved, /^Uncommitted: unknown/m);
  assert.doesNotMatch(saved, /Uncommitted: nothing/);
});

test('no checkpoint in the message: asked once more, then failed, and the limit is never touched', async (t) => {
  const w = world(t);
  w.click();
  await w.hook('FileChanged', { file_path: w.store.requestFile(A) });
  const first = await w.hook('Stop', { last_assistant_message: 'All done.' });
  assert.equal(first.code, 2);
  assert.ok(first.err.includes(BEGIN));
  const second = await w.hook('Stop', { last_assistant_message: BEGIN + '\n' + BODY });   // cut off
  assert.equal(second.code, 0);
  assert.equal(w.phase(), 'failed');
  assert.match(w.reason(), /cut off/);
  assert.equal(w.read(), null);
  assert.equal((await w.hook('Stop', { last_assistant_message: 'More.' })).code, 0, 'and the session is left alone');
});

test('a settings file that does not parse stays as it is, and the request fails with the reason', async (t) => {
  const w = world(t, '{ "env": { // mine\n } }');
  const r = await w.toCompacting();
  assert.equal(r.code, 0);
  assert.equal(w.phase(), 'failed');
  assert.match(w.reason(), /settings\.local\.json/);
  assert.equal(w.read(), '{ "env": { // mine\n } }');
  assert.equal(w.store.readLock(w.localFile), null);
});

test('a session that does not reload its settings: the undo goes into the file, the request fails, and a sweep takes the key out', async (t) => {
  const w = world(t);
  w.click();
  await w.hook('FileChanged', { file_path: w.store.requestFile(A) });
  const r = await w.hook('Stop', { last_assistant_message: message(BODY) });   // nobody answers
  assert.equal(r.code, 0);
  assert.equal(w.phase(), 'failed');
  assert.equal(w.limit(), 'auto', 'it may still load the low one late, and then this');
  w.store.sweepLocks(Date.now() + 4 * 60000);
  assert.equal(w.read(), null);
});

test('the turn ends without a compact: limit back, failed, and the checkpoint waits for a compact by hand', async (t) => {
  const w = world(t);
  await w.toCompacting();
  const r = await w.answer(() => w.hook('Stop', { last_assistant_message: 'Went on.' }, { env: LOW }));
  assert.equal(r.code, 0);
  assert.equal(w.phase(), 'failed');
  assert.equal(w.store.readRequest(A).manual, true);
  assert.equal(w.read(), null);
  const start = await w.hook('SessionStart', { source: 'compact' });
  assert.ok(JSON.parse(start.out).hookSpecificOutput.additionalContext.includes(BODY));
  assert.equal(w.phase(), 'done');
});

test('a failed request never brings an old checkpoint back: not after another finished turn, not after ten minutes', async (t) => {
  const w = world(t);
  const context = async () => JSON.parse((await w.hook('SessionStart', { source: 'compact' })).out).hookSpecificOutput.additionalContext;
  const fail = async () => { await w.toCompacting(); await w.answer(() => w.hook('Stop', { last_assistant_message: 'x' }, { env: LOW })); };
  await fail();
  await w.hook('Stop', { last_assistant_message: 'The user went on with other work.' });
  assert.equal(await context(), undefined);
  await fail();
  const req = w.store.readRequest(A);
  fs.writeFileSync(w.store.requestFile(A), JSON.stringify(Object.assign(req, { failedAt: Date.now() - 11 * 60000 })));
  assert.equal(await context(), undefined);
});

test('a long checkpoint goes by its path: a hook text is cut at 10,000 characters', async (t) => {
  const w = world(t);
  const long = BODY + '\n' + 'detail '.repeat(1300);
  await w.toCompacting(A, { last_assistant_message: message(long) });
  await w.answer(() => w.hook('PreCompact', { trigger: 'auto' }, { env: LOW }));
  const ctx = JSON.parse((await w.hook('SessionStart', { source: 'compact' }, { env: 'auto' })).out).hookSpecificOutput.additionalContext;
  assert.ok(ctx.length < 2000);
  assert.ok(ctx.includes(w.store.readRequest(A).checkpoint));
});

for (const own of [undefined, '500000']) {
  test('the early undo did not get through: the session start after the compact undoes the limit again' + (own ? ', to its own ' + own : ''), async (t) => {
    const text = own ? JSON.stringify({ env: { [VAR]: own } }, null, 2) + '\n' : null;
    const w = world(t, text === null ? undefined : text);
    w.click();
    await w.hook('FileChanged', { file_path: w.store.requestFile(A) });
    await w.answer(() => w.hook('Stop', { last_assistant_message: message(BODY) }, { env: own }));
    await w.hook('PreCompact', { trigger: 'auto' }, { env: LOW });              // nobody answers: the session kept the low limit
    const r = await w.answer(() => w.hook('SessionStart', { source: 'compact' }, { env: LOW }));
    assert.deepEqual(r.limits.slice(0, 2), [undefined, own || 'auto'], 'out and in again: the same value once more would be no change to load');
    assert.equal(w.read(), text);
    assert.equal(w.phase(), 'done');
    assert.equal(w.store.readLock(w.localFile), null);
  });
}

test('the undo is never seen: the checkpoint comes back, and the folder stays locked with the undo in the file until a sweep', async (t) => {
  const w = world(t);
  await w.toCompacting();
  await w.hook('PreCompact', { trigger: 'auto' }, { env: LOW });
  const r = await w.hook('SessionStart', { source: 'compact' }, { env: LOW });
  assert.ok(JSON.parse(r.out).hookSpecificOutput.additionalContext.includes(BODY));
  assert.equal(w.limit(), 'auto');
  assert.equal(w.store.readLock(w.localFile).sessionId, A);
  w.store.sweepLocks(Date.now() + 4 * 60000);
  assert.equal(w.read(), null);
  assert.equal(w.store.readLock(w.localFile), null);
});

test('a request for an earlier process of the session is over when it starts again: no board has to be there', async (t) => {
  const w = world(t);
  w.click(A, DEAD);
  await w.hook('SessionStart', { source: 'resume' });
  assert.deepEqual([w.phase(), w.reason()], ['failed', 'the session was restarted']);
  const r = await w.hook('Stop', { last_assistant_message: 'Done.' });
  assert.equal(r.code, 0, 'its next turn ends as always');
});

test('what was done or said after the checkpoint goes before it', async (t) => {
  const w = world(t);
  await w.toCompacting();
  await w.answer(() => w.hook('Stop', { last_assistant_message: 'Did step three.' }, { env: LOW }));   // a whole turn without a compact
  const ctx = JSON.parse((await w.hook('SessionStart', { source: 'compact' })).out).hookSpecificOutput.additionalContext;
  assert.match(ctx, /after the checkpoint is only in the summary, and that goes first/);
});

test('a settings change between the comparison and the write is kept: Windows may refuse the first rename for a while', (t) => {
  const w = world(t, { env: { KEEP: '1' } });
  const store = hookApi.createStore(w.root, { patience: 5 });
  const rename = fs.renameSync;
  let refused = 0;
  t.after(() => { fs.renameSync = rename; });
  fs.renameSync = (from, to) => {
    if (to === w.localFile && !refused++) {
      fs.writeFileSync(w.localFile, JSON.stringify({ env: { KEEP: '1' }, permissions: { allow: ['Bash(ls)'] } }, null, 2));
      throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    }
    return rename(from, to);
  };
  store.setLimit(w.localFile, LOW, true);
  const s = JSON.parse(w.read());
  assert.deepEqual([s.permissions, s.env], [{ allow: ['Bash(ls)'] }, { KEEP: '1', [VAR]: LOW }]);
});

test('six processes want one folder at once: one holds it at a time, and the limit from before comes back', async (t) => {
  const text = JSON.stringify({ env: { [VAR]: '500000' } }, null, 2) + '\n';
  const w = world(t, text);
  const worker = path.join(w.dir, 'worker.cjs');
  const held = path.join(w.dir, 'held');
  fs.writeFileSync(worker, `
    const fs = require('fs');
    const [hook, root, file, held, n] = process.argv.slice(2);
    const store = require(hook).createStore(root);
    const id = n.repeat(8) + '-2222-4333-8444-555555555555';
    for (let i = 0; i < 4; i++) {
      const lock = store.takeLock(file, { sessionId: id, pid: process.pid, normal: '500000' }, 60000);
      if (!lock) throw new Error('no lock');
      if (lock.before !== '500000') throw new Error('before is ' + lock.before);
      fs.writeFileSync(held, n, { flag: 'wx' });                 // fails when another one is in here too
      store.lowerLimit(lock);
      store.undoLimit(lock, '500000');
      fs.unlinkSync(held);
      store.releaseLock(lock);
    }`);
  const runs = await Promise.all(['1', '2', '3', '4', '5', '6'].map((n) => new Promise((resolve) => {
    const p = spawn(process.execPath, [worker, HOOK, w.root, w.localFile, held, n]);
    let err = '';
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => resolve(code === 0 ? 'ok' : err));
  })));
  assert.deepEqual(runs, ['ok', 'ok', 'ok', 'ok', 'ok', 'ok']);
  assert.equal(w.read(), text);
  assert.deepEqual(fs.readdirSync(path.join(w.root, 'locks')), []);
});

test('a folder someone is at right now is left alone; a mark left by a crash does not block it for good', (t) => {
  const w = world(t);
  const lock = w.store.takeLock(w.localFile, { sessionId: A, pid: process.pid, normal: 'auto' }, 0);
  const busy = w.store.lockFile(w.localFile) + '.busy';
  fs.writeFileSync(busy, 'x');
  assert.throws(() => w.store.releaseLock(lock), { code: 'EBUSY' });
  assert.equal(w.store.readLock(w.localFile).sessionId, A);
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(busy, old, old);
  w.store.releaseLock(lock);
  assert.equal(w.store.readLock(w.localFile), null);
  assert.equal(fs.existsSync(busy), false);
});

test('other sessions in the folder keep their limit: both of our values are blocked, everything else loads', async (t) => {
  const w = world(t);
  await w.toCompacting();
  const change = (env, extra) => w.hook('ConfigChange', Object.assign({ session_id: B, source: 'local_settings' }, extra), { env });
  assert.equal((await change()).code, 2, 'the low limit');
  assert.equal((await change(undefined, { source: 'user_settings' })).code, 0, 'another file is none of our business');
  await w.answer(() => w.hook('PreCompact', { trigger: 'auto' }, { env: LOW }));
  assert.equal((await change('500000')).code, 2, 'the undo would replace a limit of its own');
  assert.equal((await change(LOW)).code, 0, 'one that caught the low limit has to get the undo');
  await w.hook('SessionStart', { source: 'compact' }, { env: 'auto' });
  assert.equal((await change()).code, 0, 'the key is gone: the reload brings everything else');
});

test('a guard that cannot read blocks; every other failure lets the session go on', async (t) => {
  const w = world(t);
  fs.mkdirSync(w.localFile);                                                  // reading a folder fails
  assert.equal((await w.hook('ConfigChange', { session_id: B, source: 'local_settings' })).code, 2);
  assert.equal((await w.hook('Stop', null, { raw: 'not json' })).code, 0);
  assert.equal((await w.hook('Stop', { session_id: '../../x' })).code, 0);
});

test('an automatic compact on the low limit is blocked in every session but the target, up to 300k tokens', async (t) => {
  const w = world(t);
  await w.toCompacting();
  const transcript = path.join(w.dir, 'b.jsonl');
  const usage = (n) => fs.writeFileSync(transcript, JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 5, cache_read_input_tokens: n, cache_creation_input_tokens: 0 } } }) + '\n');
  const compact = (extra, env) => w.hook('PreCompact', Object.assign({ session_id: B, trigger: 'auto', transcript_path: transcript }, extra), { env });
  usage(90000);
  assert.equal((await compact({}, LOW)).code, 2);
  assert.equal((await compact({ trigger: 'manual' }, LOW)).code, 0, 'a compact by hand is the user\'s');
  assert.equal((await compact({}, undefined)).code, 0, 'its own limit, its own compact');
  usage(310000);
  assert.equal((await compact({}, LOW)).code, 0, 'a session left on the low limit still compacts in time');
  assert.equal((await compact({ session_id: A, agent_id: 'agent-1' }, LOW)).code, 2, 'a subagent of the target');
  assert.equal(w.limit(), LOW, 'and it does not undo the limit its session still needs');
});

test('two sessions in one folder: the second waits for the first, and the value from before both comes back', async (t) => {
  const text = JSON.stringify({ env: { KEEP: '1' } }, null, 2) + '\n';
  const w = world(t, text);
  await w.toCompacting(A);
  w.click(B);
  await w.hook('FileChanged', { session_id: B, file_path: w.store.requestFile(B) });
  let second = null;
  const waiting = w.answer(() => w.hook('Stop', { session_id: B, last_assistant_message: message(BODY) }).then((r) => { second = r; return r; }), B);
  await sleep(900);
  assert.equal(second, null, 'still waiting');
  assert.equal(w.store.readLock(w.localFile).sessionId, A);
  await w.hook('PreCompact', { trigger: 'auto' }, { env: LOW });
  await w.hook('SessionStart', { source: 'compact' }, { env: 'auto' });
  await waiting;
  assert.equal(second.code, 2);
  assert.equal(w.store.readLock(w.localFile).sessionId, B);
  assert.equal(w.limit(), LOW);
  await w.answer(() => w.hook('PreCompact', { session_id: B, trigger: 'auto' }, { env: LOW }), B);
  await w.hook('SessionStart', { session_id: B, source: 'compact' }, { env: 'auto' });
  assert.equal(w.read(), text);
});

test('its process died on the low limit: the next session that starts in the folder cleans up, without any board', async (t) => {
  const text = JSON.stringify({ env: { KEEP: '1' } }, null, 2) + '\n';
  const w = world(t, text);
  await w.toCompacting();
  const lock = w.store.lockFile(w.localFile);
  fs.writeFileSync(lock, JSON.stringify(Object.assign(JSON.parse(fs.readFileSync(lock, 'utf8')), { pid: DEAD })));
  const r = await w.answer(() => w.hook('SessionStart', { session_id: B, source: 'startup' }, { env: LOW }), B);
  assert.equal(r.code, 0);
  assert.deepEqual(r.limits.slice(0, 1), ['auto'], 'first the undo, for the sessions that caught it');
  assert.equal(w.read(), text);
  assert.equal(fs.existsSync(lock), false);
});

test('a lock that nobody can read is removed once it is old, and one that was taken over is not released by its earlier owner', (t) => {
  const w = world(t);
  const file = w.store.lockFile(w.localFile);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '');
  w.store.sweepLocks(Date.now());
  assert.ok(fs.existsSync(file), 'it may be in the making');
  w.store.sweepLocks(Date.now() + 4 * 60000);
  assert.equal(fs.existsSync(file), false);
  const first = w.store.takeLock(w.localFile, { sessionId: A, pid: process.pid, normal: 'auto' }, 0);
  fs.writeFileSync(file, JSON.stringify(Object.assign({}, first, { sessionId: B })));
  w.store.setLimit(w.localFile, LOW, false);
  w.store.releaseLock(first);
  assert.equal(w.limit(), LOW);
  assert.equal(w.store.readLock(w.localFile).sessionId, B);
});

test('a live owner is left alone at a session start', async (t) => {
  const w = world(t);
  await w.toCompacting();
  await w.hook('SessionStart', { session_id: B, source: 'startup' });
  assert.equal(w.limit(), LOW);
});

test('five checkpoints are kept per session, the newest ones', async (t) => {
  const w = world(t);
  const dir = path.join(w.root, 'checkpoints', A);
  fs.mkdirSync(dir, { recursive: true });
  for (let i = 1; i <= 6; i++) fs.writeFileSync(path.join(dir, '2020010' + i + '-000000.md'), 'old');
  await w.toCompacting();
  const left = fs.readdirSync(dir).sort();
  assert.equal(left.length, 5);
  assert.equal(left[0], '20200103-000000.md');
  assert.equal(path.join(dir, left[4]), w.store.readRequest(A).checkpoint);
});

test('expiry, as the board runs it: each phase has its own limit, and a dead process ends every one', () => {
  const now = 10000000;
  const at = (phase, ago, extra) => Object.assign({ phase, pid: process.pid, at: now - ago, times: { [phase]: now - ago } }, extra);
  const why = (r, o) => hookApi.expired(r, Object.assign({ now, alive: true, status: 'idle' }, o));
  assert.equal(why(at('requested', 30000)), null);
  assert.match(why(at('requested', 61000)), /did not take/);
  assert.equal(why(at('requested', 61000), { status: 'busy' }), null, 'a busy one takes it when its turn ends');
  assert.equal(why(at('requested', 61000), { status: 'waiting' }), null, 'and so does one that waits for a permission in that turn');
  assert.equal(why(at('saving', 30 * 60000), { status: 'busy' }), null, 'a running command may take long');
  assert.equal(why(at('saving', 5000)), null, 'it may just be waking up');
  assert.match(why(at('saving', 21000)), /interrupted/, 'idle while it should save: the user stopped it');
  assert.match(why(at('saving', 61 * 60000), { status: 'busy' }), /checkpoint/);
  assert.equal(why(at('compacting', 2 * 60000)), null);
  assert.match(why(at('compacting', 5 * 60000 + 1)), /did not compact/);
  assert.match(why(at('compacting', 1000), { alive: false }), /ended/);
  for (const phase of ['requested', 'saving']) assert.equal(why(at(phase, 120000), { status: 'unknown' }), null, 'a poll that failed says nothing about it');
  assert.equal(why(at('done', 99999999), { alive: false }), null);
});
