// Stand-in for the Claude Code CLI in the usage tests. Reads the control request from stdin
// and answers according to SB_SHIM_MODE: ok (default), hang, garbage, exit2, error. When
// SB_SHIM_MODE_FILE names a file, its content is the mode, read at every spawn, so a running
// server can be switched between modes (the browser-page checks of the ↻ busy state).
// `claude agents --json` answers with SB_SHIM_AGENTS (a JSON list of rows) or an empty list,
// so a page served against the shim keeps polling and a test can seed live rows; with
// SB_SHIM_AGENTS=hang it does not answer for 30 s and leaves its pid in SB_SHIM_PIDFILE.
'use strict';
const fs = require('fs');

// SB_SHIM_CALLS names a file that gets a line with the arguments of every call. Node writes it: two
// `echo >>` of cmd.exe at the same moment lose a line.
if (process.env.SB_SHIM_CALLS) fs.appendFileSync(process.env.SB_SHIM_CALLS, process.argv.slice(2).join(' ') + '\n');

// SB_SHIM_OLD=1 plays a CLI from before `agents --json` and `get_usage` (2.1.128 answers so), =usage
// one that lists sessions and only has no `get_usage`, =ancient one that knows no option of the probe.
const OLD = process.env.SB_SHIM_OLD;
if ((OLD === '1' || OLD === 'ancient') && process.argv.includes('agents')) { process.stderr.write("error: unknown option '--json'\n"); process.exit(1); }
if (OLD === 'ancient' && process.argv.includes('--no-session-persistence')) { process.stderr.write("error: unknown option '--no-session-persistence'\n"); process.exit(1); }
if (process.argv.includes('agents') && process.env.SB_SHIM_AGENTS === 'hang') {
  fs.writeFileSync(process.env.SB_SHIM_PIDFILE, String(process.pid));
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);
}
if (process.argv.includes('agents')) { process.stdout.write((process.env.SB_SHIM_AGENTS || '[]') + '\n'); process.exit(0); }
// `claude auth status --json`: the account the CLI is signed in with, by SB_SHIM_AUTH: ok
// (default), notice (a text line before the JSON), loggedout (exit 1 too, as the real one), fail (exit 1: a
// CLI without the command), hang (falls through to the stdin flow in hang mode, so the process stays alive).
if (process.argv.includes('auth')) {
  const auth = process.env.SB_SHIM_AUTH || 'ok';
  if (auth === 'hang') {
    process.env.SB_SHIM_MODE = 'hang';
  } else if (auth === 'fail') {
    process.stderr.write("error: unknown command 'auth'\n");
    process.exit(1);
  } else {
    const body = auth === 'loggedout'
      ? { loggedIn: false, authMethod: 'none', apiProvider: 'firstParty', email: null }
      : { loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', analyticsDisabled: false, email: 'dev@example.com', orgId: 'org-1', orgName: 'Example', subscriptionType: 'team' };
    if (auth === 'notice') process.stdout.write('Update available: 9.9.9\n');
    process.stdout.write(JSON.stringify(body, null, 2) + '\n');
    process.exit(auth === 'loggedout' ? 1 : 0);
  }
}
// `claude stop <job>`: the daemon would stop the job; here SB_SHIM_STOP_KILL_PID names the
// process to end (SB_SHIM_STOP_FAIL, "job" or "session", makes it answer "No job matching" or, as newer ones do, "No session matching" with exit 1). With
// SB_SHIM_STOP_GATE the stop writes <gate>.reached and waits (at most 15 s) until the file
// <gate> exists, so a test can do its part while the end is under way and the job still runs.
if (process.argv.includes('stop')) {
  const victim = Number(process.env.SB_SHIM_STOP_KILL_PID);
  const end = () => { if (victim) { try { process.kill(victim); } catch (_) { /* already gone */ } } };
  if (process.env.SB_SHIM_STOP_FAIL) { end(); process.stderr.write('No ' + process.env.SB_SHIM_STOP_FAIL + " matching '" + process.argv[process.argv.length - 1] + "'.\n"); process.exit(1); }
  const gate = process.env.SB_SHIM_STOP_GATE;
  if (gate) {
    fs.writeFileSync(gate + '.reached', '');
    const nap = new Int32Array(new SharedArrayBuffer(4));
    for (const until = Date.now() + 15000; !fs.existsSync(gate) && Date.now() < until;) Atomics.wait(nap, 0, 0, 25);
  }
  end();
  process.stdout.write('Stopped ' + process.argv[process.argv.length - 1] + '\n');
  process.exit(0);
}

const modeFile = process.env.SB_SHIM_MODE_FILE;
let fileMode = '';
if (modeFile) { try { fileMode = fs.readFileSync(modeFile, 'utf8').trim(); } catch (_) { fileMode = ''; } }
const mode = fileMode || process.env.SB_SHIM_MODE || 'ok';
if (process.env.SB_SHIM_PIDFILE) fs.writeFileSync(process.env.SB_SHIM_PIDFILE, String(process.pid));

// `claude -p --output-format text`: the title call. The prompt arrives on stdin (copied to
// SB_SHIM_TITLE_PROMPT_FILE when set) and the answer follows SB_SHIM_TITLE: ok (default: a
// warning line, then a quoted title with a trailing period), fail (exit 1), empty, hang.
const TITLE_CALL = process.argv.includes('--output-format') && process.argv.includes('text');
if (TITLE_CALL) {
  let prompt = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => { prompt += d; });
  process.stdin.on('end', () => {
    if (process.env.SB_SHIM_TITLE_PROMPT_FILE) fs.writeFileSync(process.env.SB_SHIM_TITLE_PROMPT_FILE, prompt);
    const title = process.env.SB_SHIM_TITLE || 'ok';
    if (title === 'hang') { setTimeout(() => {}, 120000); return; }
    if (title === 'fail') { process.stderr.write('API Error: model not available\n'); process.exit(1); }
    if (title === 'empty') process.exit(0);
    process.stdout.write('Permission allow rule warning line\n');
    process.stdout.write('"Walnut threshold fix verified on Thor."\n');
    process.exit(0);
  });
}

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  if (TITLE_CALL) return;
  const m = input.match(/"request_id":"([^"]+)"/);
  const id = m ? m[1] : 'unknown';
  if (mode === 'hang') { setTimeout(() => {}, 120000); return; }
  if (mode === 'garbage') { process.stdout.write('not json at all\n'); process.exit(0); }
  if (mode === 'exit2') { process.stderr.write('boom: bad flag\nmore\n'); process.exit(2); }
  if (OLD === '1' || OLD === 'usage') {
    process.stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'error', request_id: id, error: 'Unsupported control request subtype: get_usage' } }) + '\n');
    process.exit(0);
  }
  if (mode === 'error') {
    process.stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'error', request_id: id, error: 'get_usage is not supported in this context' } }) + '\n');
    process.exit(0);
  }
  const body = process.env.SB_SHIM_BODY ? JSON.parse(process.env.SB_SHIM_BODY) : {
    subscription_type: 'team',
    rate_limits_available: true,
    rate_limits: {
      five_hour: { utilization: 42.4, resets_at: '2026-09-24T16:30:00+00:00' },
      seven_day: { utilization: 14, resets_at: '2026-09-30T05:59:59+00:00' },
      seven_day_opus: null,
      extra_usage: { is_enabled: false },
    },
  };
  process.stdout.write(JSON.stringify({ type: 'system', subtype: 'commands_changed', commands: [] }) + '\n');
  process.stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: id, response: body } }) + '\n');
  process.exit(0);
});
