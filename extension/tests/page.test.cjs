'use strict';
/*
 * The page's archive, section and Mute flows, driven in a headless Chromium over the
 * DevTools protocol against an in-test HTTP server that serves index.html and plays scripted
 * /api answers. Skipped with a reason when no Chromium is found (tools/chrome.cjs knows
 * the usual paths).
 *
 *   node:test ──▶ fake API (http) ◀── index.html in headless Chrome ◀── CDP over Node's WebSocket
 *                   scripted /api/sessions, /api/end, /api/unarchive, /api/mute, /api/unmute,
 *                   /api/search, /api/focus; every call except the poll is recorded for the assertions
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { browser, freePort, startChrome } = require('../../tools/chrome.cjs');
const chromeLock = require('./shim/chrome-lock.cjs');

let CHROME = null;
try { CHROME = browser(); } catch (_) { CHROME = null; }
const opts = { skip: CHROME ? false : 'no Chromium found; set SCREENSHOT_BROWSER to run the page suite', timeout: 60000 };

const INDEX = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const TOKEN = 'test-token';
const A = 'aaaaaaaa-1111-4111-8111-111111111111';
const B = 'bbbbbbbb-2222-4222-8222-222222222222';
const P = 'cccccccc-3333-4333-8333-333333333333';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const NL = String.fromCharCode(10);

// One "now" per test for the fixtures. Rows built a moment apart with the same ago() must carry the
// same time, or the clock ticking between two of them decides their order instead of the test.
const fixtureClock = { now: Date.now() };
test.beforeEach(() => { fixtureClock.now = Date.now(); });
const ago = (minutes) => fixtureClock.now - minutes * 60000;   // the time of a last message that many minutes back
function row(sessionId, title, status, extra) {
  const r = Object.assign({ sessionId, title, status, waitingFor: status === 'waiting' ? 'permission prompt' : null, name: null, lastPrompt: null, cwd: 'C:\\code\\x', window: { id: 1, label: 'x' }, activityAt: ago(1), workingSince: null, lockSlot: null, contextTokens: 1000, transcriptPath: null, kind: 'interactive', pid: 100, archived: false }, extra);
  if (r.status === 'busy' && r.workingSince == null) r.workingSince = r.activityAt;   // a busy row works since its last message unless the test says otherwise
  return r;
}
function snapshotOf(sessions, extra) {
  return Object.assign({ at: Date.now(), stale: false, error: null, limits: { compact: 100000, save: 90000 }, platform: 'win32', sessions, usage: { state: 'ok', at: Date.now(), ageSeconds: 0, subscriptionType: 'x', windows: { five_hour: { label: '5h', usedPct: 1, resetsAt: null, expired: false } }, account: { loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', email: 'dev@example.com', orgName: 'Example', subscriptionType: 'x' }, accountError: null } }, extra || {});
}

// -- fake API ----------------------------------------------------------------------------

/** A title write as the server does it: the next snapshot reads the new title back. */
function titleWritten(id, t) {
  const r = ((fake.snapshot && fake.snapshot.sessions) || []).find((x) => x.sessionId === id);
  if (r) r.title = t;
  return { status: 200, body: { ok: true, title: t } };
}
const fake = { snapshot: snapshotOf([]), end: () => ({ status: 200, body: { ok: true, code: 'ended' } }), unarchive: () => ({ status: 200, body: { ok: true, restoredTo: null } }), suggest: () => ({ status: 200, body: { ok: true, title: 'Suggested by model' } }), title: (id, t) => titleWritten(id, t), mute: () => ({ status: 200, body: { ok: true, muted: true } }), unmute: () => ({ status: 200, body: { ok: true, muted: false } }), search: { rows: [] }, calls: [] };
const locksOk = () => ({ status: 200, body: { ok: true, set: 0, moved: 0, cleared: 0 } });
fake.locks = locksOk;
const groupsOk = () => ({ status: 200, body: { ok: true } });
fake.groups = groupsOk;
fake.show = (v) => ({ status: 200, body: { ok: true, show: v } });
fake.archive = () => ({ status: 200, body: { ok: true, moved: true } });
let PORT = 0;
function json(res, code, body) { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); }
function serve(req, res) {
  const u = new URL(req.url, 'http://127.0.0.1:' + PORT);
  if (u.pathname === '/') {
    const html = INDEX
      .replace('<meta charset="utf-8">', '<meta charset="utf-8"><meta name="board-token" content="' + TOKEN + '">')
      .replace('var POLL_MS = 4000;', 'var POLL_MS = 250;')
      .replace('var ORDER_PENDING_MS = 10000;', 'var ORDER_PENDING_MS = ' + (Number(u.searchParams.get('hold')) || 10000) + ';')   // a test may shorten the hold of a pending change
      .replace('var LOCK_REPLY_MS = 30000;', 'var LOCK_REPLY_MS = ' + (Number(u.searchParams.get('reply')) || 30000) + ';')   // and the time a lock request gets for its answer
      .replace('<script>', '<script>' + (u.searchParams.get('webview') === '1' ? 'window.__posted = []; window.acquireVsCodeApi = function () { return { postMessage: function (m) { window.__posted.push(m); }, getState: function () { return null; }, setState: function () {} }; }; ' : '') + 'window.confirm = function () { return window.__confirmAnswer !== false; }; window.__prompts = []; window.prompt = function (m, v) { window.__prompts.push([m, v]); return window.__promptAnswer === undefined ? null : window.__promptAnswer; };'
        + ' Object.defineProperty(navigator, "clipboard", { value: { writeText: function (t) { window.__copied = t; return Promise.resolve(); } } }); window.Notification = undefined;</script>\n<script>');
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
    return;
  }
  if (req.headers['x-board-token'] !== TOKEN) return json(res, 403, { error: 'forbidden' });
  if (u.pathname === '/api/sessions') {
    fake.polls = (fake.polls || 0) + 1;
    const body = fake.snapshot;                                // the board as it was when asked
    const ms = fake.slowSnapshot ? fake.slowSnapshot() : 0;    // a test can make one answer come late
    const drop = fake.dropSnapshot ? fake.dropSnapshot() : 0;  // or break one request off after a while, so its fetch fails
    if (drop) return setTimeout(() => res.destroy(), drop);
    return ms ? setTimeout(() => json(res, 200, body), ms) : json(res, 200, body);
  }
  if ((u.pathname === '/api/locks' || u.pathname === '/api/groups') && req.method === 'POST') {
    let text = '';
    req.on('data', (d) => { text += d; });
    req.on('end', () => {
      let body = null;
      try { body = JSON.parse(text); } catch (_) { /* recorded as null */ }
      fake.calls.push({ method: req.method, path: u.pathname, query: u.search, body });
      const r = (u.pathname === '/api/groups' ? fake.groups : fake.locks)(body || {});
      if (r.never) return;                                   // taken, never answered: the page has to give up on it by itself
      setTimeout(() => json(res, r.status, r.body), r.delayMs || 0);
    });
    return;
  }
  fake.calls.push({ method: req.method, path: u.pathname, query: u.search });
  if (u.pathname.startsWith('/api/end/')) { const r = fake.end(u.pathname.slice('/api/end/'.length), u.searchParams); return json(res, r.status, r.body); }
  if (u.pathname.startsWith('/api/unarchive/')) { const r = fake.unarchive(u.pathname.slice('/api/unarchive/'.length)); return setTimeout(() => json(res, r.status, r.body), r.delayMs || 0); }
  if (u.pathname.startsWith('/api/mute/')) { const r = fake.mute(u.pathname.slice('/api/mute/'.length)); return json(res, r.status, r.body); }
  if (u.pathname.startsWith('/api/unmute/')) { const r = fake.unmute(u.pathname.slice('/api/unmute/'.length)); return json(res, r.status, r.body); }
  if (u.pathname === '/api/order/show') { const r = fake.show(u.searchParams.get('show') || ''); return json(res, r.status, r.body); }
  if (u.pathname.startsWith('/api/archive/')) { const r = fake.archive(u.pathname.slice('/api/archive/'.length)); return json(res, r.status, r.body); }
  if (u.pathname.startsWith('/api/focus/')) return json(res, 200, { ok: true });
  if (u.pathname.startsWith('/api/seen/')) return json(res, 200, { ok: true });
  if (u.pathname.startsWith('/api/title/suggest/')) { const r = fake.suggest(u.pathname.slice('/api/title/suggest/'.length)); return json(res, r.status, r.body); }
  if (u.pathname.startsWith('/api/title/')) { const r = fake.title(u.pathname.slice('/api/title/'.length), u.searchParams.get('title')); return json(res, r.status, r.body); }
  if (u.pathname === '/api/search') {
    return json(res, 200, Object.assign({ requestId: u.searchParams.get('requestId'), query: u.searchParams.get('q'), content: true, total: fake.search.rows.length, shown: fake.search.rows.length, partial: false, skipped: 0, rgAvailable: true }, fake.search));
  }
  return json(res, 404, { error: 'not found' });
}

// -- Chrome over the DevTools protocol ----------------------------------------------------

let server = null;
let cdp = null;   // { send, close } of the browser started by tools/chrome.cjs

test.before(async () => {
  if (!CHROME) return;
  await chromeLock.acquire(); // steps-page.test.cjs drives its own Chrome too; one at a time keeps both off a shared CPU budget
  PORT = await freePort();
  server = http.createServer(serve);
  await new Promise((res) => server.listen(PORT, '127.0.0.1', res));
  cdp = await startChrome();
});

test.after(async () => {
  if (cdp) await cdp.close();
  if (server) await new Promise((res) => server.close(res));
  if (CHROME) chromeLock.release();
});

const SAMPLE = `(function () {
  var q = function (sel) { return Array.prototype.slice.call(document.querySelectorAll(sel)); };
  var ids = function (sel) { return q(sel + ' .row[data-session]').map(function (r) { return r.getAttribute('data-session'); }); };
  var text = function (sel) { var e = document.querySelector(sel); return e ? e.textContent : null; };
  return {
    rows: ids('#sections'), archivedList: ids('#l-archived'), results: ids('#l-results'),
    sections: q('#sections > .section[data-section]').map(function (sec) { var rowsOf = function (el) { return Array.prototype.slice.call(el.querySelectorAll(':scope > .section-body > .row[data-session]')).map(function (r) { return r.getAttribute('data-session'); }); }; var h = sec.querySelector(':scope > .section-head .fold'); if (!h) return { key: sec.getAttribute('data-section'), editing: true, rows: rowsOf(sec) }; var b = h.querySelector('.badge'); var t = sec.querySelector(':scope > .section-body > .empty > button[data-act="stale"]'); return { key: sec.getAttribute('data-section'), label: h.querySelector('.label').textContent, here: !!h.querySelector('.chip.here'), expanded: h.getAttribute('aria-expanded'), folded: sec.classList.contains('folded'), badge: b ? b.textContent : null, tone: b ? (b.classList.contains('wait') ? 'wait' : 'unseen') : null, n: h.querySelector('.n').textContent, rows: rowsOf(sec), stale: t ? t.textContent : null, groups: sec.querySelectorAll('.section .section').length }; }),
    title: document.title,
    locked: q('.row.locked[data-session]').map(function (r) { return r.getAttribute('data-session'); }),
    placed: q('#sections .row[data-group]').length,
    lockMarks: q('.row .mark.lock').length,
    ages: q('#sections .row[data-session]').map(function (r) { var a = r.querySelector('.age'); return r.getAttribute('data-session') + '=' + (a ? a.textContent : ''); }),
    sortSwitch: document.getElementById('sortMode') !== null,
    posted: window.__posted || null,
    handles: q('.row .handle').length,
    focused: document.activeElement && document.activeElement.getAttribute ? document.activeElement.getAttribute('data-session') : null,
    focusedIn: (function () { var e = document.activeElement; var r = e && e.closest ? e.closest('.row[data-session]') : null; return r ? r.getAttribute('data-session') : null; })(),
    focusedAct: document.activeElement && document.activeElement.getAttribute ? document.activeElement.getAttribute('data-act') : null,
    dropMarks: q('.row.drop-before, .row.drop-after').length,
    mutedRows: q('.row.muted[data-session]').map(function (r) { return r.getAttribute('data-session'); }),
    muteMarks: q('.row .mark.muted').length,
    lineOverflow: q('.row .line').filter(function (l) { return l.scrollWidth > l.clientWidth + 1; }).length,
    notes: window.__notes || null,
    titles: q('.row[data-session]').map(function (r) { var t = r.querySelector('.title'); return r.getAttribute('data-session') + '=' + (t ? t.textContent : ''); }),
    statusWords: q('.row[data-session]').map(function (r) { var t = r.querySelector('.light'); return r.getAttribute('data-session') + '=' + (t ? t.getAttribute('aria-label') : ''); }),
    statusLines: q('.row[data-session]').map(function (r) { var t = r.querySelector('.sr'); return r.getAttribute('data-session') + '=' + (t ? t.textContent : ''); }),
    lights: q('.row[data-session]').map(function (r) { var t = r.querySelector('.light'); return r.getAttribute('data-session') + '=' + (t ? t.className.replace('light ', '') : ''); }),
    retitleBusy: q('.row .age.busy').filter(function (a) { return a.textContent === 'naming…'; }).length,
    counts: (text('#counts') || '').replace(/\\s+/g, ' ').trim(),
    toggleArchived: text('#toggleArchived'),
    confirmText: text('.row .confirm'),
    errorText: text('.row .rowerr'),
    archivedSaid: q('.row .sr').filter(function (t) { return /archived/.test(t.textContent); }).length,
    archivedWords: q('.row[data-session]').map(function (r) { var t = r.querySelector('.sr'); var m = t ? /archived[^·]*/.exec(t.textContent) : null; return r.getAttribute('data-session') + '=' + (m ? m[0].trim() : ''); }),
    paths: q('.row[data-session]').map(function (r) { return r.getAttribute('data-session') + '=' + r.getAttribute('data-path'); }),
    notice: (function () { var e = document.getElementById('notice'); return e && e.classList.contains('show') ? e.textContent : null; })(),
    dimmed: q('.row.archived').length,
    pendingEnd: JSON.parse(JSON.stringify(state.pendingEnd)),
    copied: window.__copied || null,
    filterline: (function () { var e = document.getElementById('filterline'); return e && e.style.display !== 'none' ? e.textContent : null; })(),
    agents: q('.row[data-session] .details [data-key="agent name"]').map(function (a) { return a.closest('.row').getAttribute('data-session') + '=' + a.textContent; }),
    menuOpen: state.menu ? (state.menu.group ? 'g' + state.menu.group : state.menu.sid) : null,
    menuItems: q('#menu .mi').map(function (b) { return b.getAttribute('data-act') + (b.getAttribute('aria-disabled') === 'true' ? ':off' : ''); }),
    prompts: window.__prompts || [],
    showSwitch: (function () { var b = document.querySelector('#showMode button[aria-pressed="true"]'); return b && document.getElementById('showMode').style.display !== 'none' ? b.getAttribute('data-show') : null; })(),
    endedRows: q('#sections .row.past[data-session]').map(function (r) { return r.getAttribute('data-session'); }),
    archivedInSections: q('#sections .row[data-archived="1"]').map(function (r) { return r.getAttribute('data-session'); }),
    archivedGroup: document.getElementById('g-archived').style.display !== 'none',
    copyButtons: q('[data-act="copy"]').length,
    heads: q('#sections > .section > .section-head .n').map(function (n) { return n.textContent; }),
    sids: q('.row[data-session] .sid').map(function (b) { return b.closest('.row').getAttribute('data-session') + '=' + b.textContent; }),
    details: q('.row[data-session] .details').map(function (d) { return d.closest('.row').getAttribute('data-session') + '=' + d.textContent; }),
    acct: text('.u-acct'),
    acctTitle: (function () { var e = document.querySelector('.u-acct'); return e ? e.getAttribute('title') : null; })()
  };
})()`;

/** In the page: the element a drag spec names, the height a drop there has, and whether a person could see it. */
const DRAG_JS = `
  var findDrop = function (spec) {
    if (spec.row) return document.querySelector('.row[data-session="' + spec.row + '"]');
    if (spec.head) return document.querySelector('#sections .section-head[data-group-id="' + spec.head + '"]');
    if (spec.section) return document.querySelector('#sections .section[data-section="' + spec.section + '"] > .section-head');
    if (spec.home) return document.querySelector('#sections .home-drop[data-home="' + spec.home + '"]');
    if (spec.gempty) return document.querySelector('#sections [data-section="g' + spec.gempty + '"] .gempty');
    return null;
  };
  var dropY = function (t, spec) { var r = t.getBoundingClientRect(); return spec.row ? (spec.before ? r.top + 1 : r.bottom - 1) : r.top + r.height / 2; };
  var shownEl = function (t) { var r = t.getBoundingClientRect(); return r.width > 0 && r.height > 0; };`;

/** One page of the board in the test Chrome: its target, its evaluator and what every kind of page needs. */
async function attachPage(query) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'http://127.0.0.1:' + PORT + '/' + (query || '') });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  await cdp.send('Runtime.enable', {}, sessionId);
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }, sessionId);   // a page in the background tab still takes focus and its events, as the focused window it stands for
  const ev = async (expr) => {
    const r = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, sessionId);
    if (r.exceptionDetails) throw new Error('page: ' + ((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text));
    return r.result.value;
  };
  // where an element is on screen, and whether a person could press it there
  const box = (sel, scroll) => ev('(function () { var e = document.querySelector(' + JSON.stringify(sel) + '); if (!e) return null; if (' + (scroll ? 'true' : 'false') + ') e.scrollIntoView({ block: "center" });'
    + ' var r = e.getBoundingClientRect(); var cs = getComputedStyle(e); var row = e.closest(".row");'
    + ' var moving = Boolean(row && (row.style.transform || getComputedStyle(row).transform !== "none"));'
    + ' return { moving: moving, x: r.left + r.width / 2, y: r.top + r.height / 2, hidden: cs.visibility === "hidden" || cs.display === "none" || Number(cs.opacity) === 0 || r.width === 0 || r.height === 0, disabled: e.disabled === true || e.getAttribute("aria-disabled") === "true" }; })()');
  // where an element comes to rest: a row that changed its place glides there for 0.3 s, and a hand aims where it stops
  const settledBox = async (sel, scroll) => {
    let a = await box(sel, scroll);
    for (let k = 0; a && k < 20; k++) {
      await sleep(40);
      const b = await box(sel, false);
      if (!b || (!b.moving && Math.abs(b.x - a.x) < 0.5 && Math.abs(b.y - a.y) < 0.5)) return b;
      a = b;
    }
    return a;
  };
  const mouse = (type, x, y, extra) => cdp.send('Input.dispatchMouseEvent', Object.assign({ type, x, y, button: 'none', clickCount: 0 }, extra), sessionId);
  const KEYS = { Backspace: 8, Delete: 46, Escape: 27, Enter: 13, Tab: 9, ArrowDown: 40, ArrowUp: 38, ArrowLeft: 37, ArrowRight: 39, Home: 36, End: 35, F2: 113, F10: 121, ' ': 32 };
  const waitEval = async (expr, what) => {
    const start = Date.now();
    while (Date.now() - start < 10000) { if (await ev(expr)) return true; await sleep(50); }
    throw new Error('timed out waiting for ' + what);
  };
  const page = {
    eval: ev,
    sessionId,
    sample: () => ev(SAMPLE),
    click: (sel) => ev('(function () { var e = document.querySelector(' + JSON.stringify(sel) + '); if (!e) throw new Error("no element " + ' + JSON.stringify(sel) + '); e.click(); return true; })()'),
    /** A press at a fixed spot of the page, as a hand that does not move between two clicks gives. */
    pressAt: async (x, y) => {
      await mouse('mouseMoved', x, y);
      await mouse('mousePressed', x, y, { button: 'left', clickCount: 1 });
      await mouse('mouseReleased', x, y, { button: 'left', clickCount: 1 });
    },
    until: async (pred, what) => {
      const start = Date.now();
      let s = null;
      while (Date.now() - start < 20000) { try { s = await ev(SAMPLE); if (pred(s)) return s; } catch (_) { /* page still loading */ } await sleep(100); }
      throw new Error('timed out waiting for ' + what + '; last sample: ' + JSON.stringify(s));
    },
    close: () => cdp.send('Target.closeTarget', { targetId }),
    /** The pointer goes to the element and, unless `how` is 'move', presses it there (left, or 'right'). */
    pointer: async (sel, how, scroll) => {
      const b = await settledBox(sel, scroll !== false);
      if (!b) throw new Error('no element ' + sel);
      await mouse('mouseMoved', b.x, b.y);
      if (how === 'move') return b;
      const button = how === 'right' ? 'right' : 'left';
      await mouse('mousePressed', b.x, b.y, { button, clickCount: 1 });
      await mouse('mouseReleased', b.x, b.y, { button, clickCount: 1 });
      return b;
    },
    /** Text as typed into the focused field. */
    insert: (text) => cdp.send('Input.insertText', { text }, sessionId),
    /** A key as typed, to whatever has the focus; `mods`: 1 Alt, 2 Ctrl, 8 Shift. */
    press: async (key, mods) => {
      const code = KEYS[key] || key.toUpperCase().charCodeAt(0);
      const base = { key, code: key === ' ' ? 'Space' : key, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code, modifiers: mods || 0 };
      await cdp.send('Input.dispatchKeyEvent', Object.assign({ type: 'rawKeyDown' }, base), sessionId);
      if (key === 'Enter' || key === ' ') await cdp.send('Input.dispatchKeyEvent', Object.assign({ type: 'char', text: key === 'Enter' ? String.fromCharCode(13) : ' ' }, base), sessionId);
      await cdp.send('Input.dispatchKeyEvent', Object.assign({ type: 'keyUp' }, base), sessionId);
    },
    /** Open a row's menu the way a pointer does: hover the row, so its ⋯ shows, and press ⋯. Fails when ⋯ stays hidden or disabled. */
    openMenu: async (sid) => {
      const more = '.row[data-session="' + sid + '"] [data-act="menu"]';
      // a poll can reorder the rows between aiming and pressing; a hand then presses again
      for (let attempt = 0; attempt < 4; attempt++) {
        const at = await settledBox(more, true);          // also after the scroll that brought it into view
        if (!at) throw new Error('no ⋯ on ' + sid);
        // a poll's render puts a new row under a pointer that stands still, and the browser marks it hovered
        // only once the pointer moves again: a hand on a mouse moves a pixel, and so does this
        let b = null;
        for (let k = 0; k < 8; k++) {
          await mouse('mouseMoved', at.x + (k % 2), at.y);
          b = await box(more, false);
          if (!b.hidden) break;
          await sleep(40);
        }
        if (b.hidden) {
          const why = await ev('(function () { var e = document.querySelector(' + JSON.stringify(more) + '); var r = e.getBoundingClientRect(); var hit = document.elementFromPoint(' + at.x + ', ' + at.y + '); var row = e.closest(".row");'
            + ' return { rect: [r.left, r.top, r.width, r.height], hit: hit ? (hit.className || hit.tagName) + " in " + ((hit.closest(".row") || {}).getAttribute ? hit.closest(".row").getAttribute("data-session") : "-") : null, rowHover: row.matches(":hover"), opacity: getComputedStyle(e).opacity, scrollY: window.scrollY, vh: innerHeight }; })()');
          throw new Error('the ⋯ of ' + sid + ' stays hidden under the pointer at ' + at.x + ',' + at.y + ': ' + JSON.stringify(why));
        }
        if (b.disabled) throw new Error('the ⋯ of ' + sid + ' is disabled');
        const onTarget = await ev('(function () { var hit = document.elementFromPoint(' + b.x + ', ' + b.y + '); var m = hit && hit.closest ? hit.closest("[data-act=menu]") : null; return Boolean(m && m.closest(".row").getAttribute("data-session") === ' + JSON.stringify(sid) + '); })()');
        if (!onTarget) continue;                           // the row moved away under the pointer: aim again
        await mouse('mousePressed', b.x, b.y, { button: 'left', clickCount: 1 });
        await mouse('mouseReleased', b.x, b.y, { button: 'left', clickCount: 1 });
        const opened = await (async () => { const t0 = Date.now(); while (Date.now() - t0 < 3000) { const v = await ev('state.menu && !document.getElementById("menu").hidden ? state.menu.sid : null'); if (v) return v; await sleep(40); } return null; })();
        if (opened === sid) return;
        if (opened) { await page.press('Escape'); await waitEval('state.menu === null', 'the wrong menu to close'); }
      }
      const st = await ev('JSON.stringify({ menu: state.menu && state.menu.sid, toggle: state.menuToggle, pressing: state.pressing, due: state.renderDue })');
      throw new Error('timed out waiting for the menu of ' + sid + ': ' + st);
    },
    /** Run one action of a row through its menu, with the pointer; fails when the item is not offered, does not show or is disabled. */
    act: async (sid, act) => {
      await page.openMenu(sid);
      const sel = '#menu .mi[data-act="' + act + '"]';
      const b = await settledBox(sel, false);
      if (!b) throw new Error('no ' + act + ' in the menu of ' + sid + ': ' + JSON.stringify(await ev('Array.prototype.map.call(document.querySelectorAll("#menu .mi"), function (b) { return b.getAttribute("data-act"); })')));
      if (b.hidden) throw new Error(act + ' is hidden in the menu of ' + sid);
      if (b.disabled) throw new Error(act + ' is disabled in the menu of ' + sid);
      await mouse('mouseMoved', b.x, b.y);
      await mouse('mousePressed', b.x, b.y, { button: 'left', clickCount: 1 });
      await mouse('mouseReleased', b.x, b.y, { button: 'left', clickCount: 1 });
    },
    /*
     * A drag by a row's grip, step by step, with synthetic drag events (VS Code's side bar runs the
     * browser's own drag; these stand in for it). `spec` names the target: { row, before },
     * { head: groupId }, { section: key } (a window section's head), { home: key } (the stand-in of a
     * window with no ungrouped row), { gempty: groupId } (an empty group's line).
     */
    dragStart: (sid) => ev('(function () { var h = document.querySelector(' + JSON.stringify(rowSel(sid) + ' .handle') + '); if (!h) return { error: "no handle" };'
      + ' window.__dt = new DataTransfer(); window.__dragFrom = h; h.closest(".row").__probe = true;'
      + ' h.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer: window.__dt })); return { started: Boolean(state.drag) }; })()'),
    dragOver: (spec) => ev('(function (spec) {' + DRAG_JS + ' var t = findDrop(spec); if (!t) return { error: "no target" };'
      + ' var over = new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: window.__dt, clientY: dropY(t, spec) }); t.dispatchEvent(over);'
      + ' return { allowed: over.defaultPrevented, shown: shownEl(t), marks: document.querySelectorAll(".row.drop-before, .row.drop-after").length, into: document.querySelectorAll(".drop-into").length,'
      + ' sameSource: Boolean(window.__dragFrom && window.__dragFrom.isConnected && window.__dragFrom.closest(".row").__probe) }; })(' + JSON.stringify(spec) + ')'),
    dropOn: (spec) => ev('(function (spec) {' + DRAG_JS + ' var t = findDrop(spec); if (!t) return { error: "no target" };'
      + ' t.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: window.__dt, clientY: dropY(t, spec) })); return true; })(' + JSON.stringify(spec) + ')'),
    dragEnd: () => ev('(function () { var h = window.__dragFrom; if (h) h.dispatchEvent(new DragEvent("dragend", { bubbles: true, cancelable: true, dataTransfer: window.__dt })); window.__dragFrom = null; return true; })()'),
    /** The whole drag: start, over the target, drop there, end. Returns what the dragover saw. */
    dragTo: async (sid, spec) => {
      const st = await page.dragStart(sid);
      if (st.error || !st.started) return Object.assign({ allowed: false }, st);
      const over = await page.dragOver(spec);
      if (!over.error) await page.dropOn(spec);
      await page.dragEnd();
      return over;
    },
    /** What a row's menu offers ('act' or 'act:off' when disabled), read from the open menu, which Escape then closes. */
    menu: async (sid) => {
      await page.openMenu(sid);
      const items = await ev('Array.prototype.map.call(document.querySelectorAll("#menu .mi"), function (b) { return b.getAttribute("data-act") + (b.getAttribute("aria-disabled") === "true" ? ":off" : ""); })');
      await page.press('Escape');
      await waitEval('state.menu === null', 'the menu to close');
      return items;
    },
  };
  return page;
}

/** The page as the browser front end serves it: it polls the fake API. */
async function openPage(query) {
  const page = await attachPage(query || '');
  const ev = page.eval;
  Object.assign(page, {
    search: (q) => ev('(function () { var q = document.getElementById("q"); q.value = ' + JSON.stringify(q) + '; q.dispatchEvent(new Event("input")); q.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" })); return true; })()'),
    type: (q) => ev('(function () { var q = document.getElementById("q"); q.value = ' + JSON.stringify(q) + '; q.dispatchEvent(new Event("input")); return true; })()'),
    key: (sid, k) => ev('(function () { var r = document.querySelector(' + JSON.stringify(rowSel(sid)) + '); if (!r) throw new Error("no row"); r.focus(); r.dispatchEvent(new KeyboardEvent("keydown", { key: ' + JSON.stringify(k) + ', altKey: true, bubbles: true, cancelable: true })); return true; })()'),
    drag: (sid, target, before) => ev('(function () { var h = document.querySelector(' + JSON.stringify(rowSel(sid) + ' .handle') + '); if (!h) return { error: "no handle" };'
      + ' var t = document.querySelector(' + JSON.stringify(rowSel(target)) + '); if (!t) return { error: "no target" };'
      + ' var dt = new DataTransfer(); h.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer: dt }));'
      + ' var rect = t.getBoundingClientRect(); var y = ' + (before ? 'rect.top + 1' : 'rect.bottom - 1') + ';'
      + ' var over = new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: dt, clientY: y }); t.dispatchEvent(over); var allowed = over.defaultPrevented;'
      + ' var marks = document.querySelectorAll(".row.drop-before, .row.drop-after").length;'
      + ' t.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt, clientY: y }));'
      + ' h.dispatchEvent(new DragEvent("dragend", { bubbles: true, cancelable: true, dataTransfer: dt }));'
      + ' return { allowed: allowed, marks: marks }; })()'),
  });
  await page.until((s) => s.counts.length > 0, 'the page to render');
  return page;
}

/** The page as a VS Code webview loads it: it posts messages to the host and hears from it; `host` plays the extension host. */
async function openWebviewPage(snapshot) {
  const page = await attachPage('?webview=1');
  page.host = (msg) => page.eval('window.postMessage(' + JSON.stringify(msg) + ', "*"); true');
  await page.until((s) => Array.isArray(s.posted) && s.posted.some((m) => m.type === 'refresh'), 'the webview page to ask for a snapshot');
  await page.host({ type: 'snapshot', data: snapshot });
  await page.until((s) => s.sections.length > 0, 'the snapshot to render');
  return page;
}

const endCalls = (id) => fake.calls.filter((c) => c.path === '/api/end/' + id);
const rowSel = (id) => '.row[data-session="' + id + '"]';

test('page: ⤓ asks Archive?, posts archive=1, and the row leaves', opts, async () => {
  fake.calls.length = 0;
  fake.snapshot = snapshotOf([row(A, 'Spike', 'idle'), row(B, 'Busy one', 'busy', { pid: 200 })]);
  fake.end = () => ({ status: 200, body: { ok: true, code: 'ended', archived: true } });
  const page = await openPage();
  await page.until((s) => s.rows.includes(A) && s.rows.includes(B), 'both rows');
  await page.act(A, 'archive');
  let s = await page.until((x) => x.confirmText === 'Archive?', 'the archive confirm to show');
  await page.click(rowSel(A) + ' .confirm');
  s = await page.until((x) => !x.rows.includes(A), 'the archived row to leave');
  assert.deepEqual(endCalls(A).map((c) => c.query), ['?archive=1']);
  assert.deepEqual(s.pendingEnd[A], { kind: 'ended', pid: 100 });
  assert.equal(s.counts, '0 need you · 1 working · 1 idle');
  fake.snapshot = snapshotOf([row(B, 'Busy one', 'busy', { pid: 200 })]);
  s = await page.until((x) => !x.pendingEnd[A], 'the ended marker to clear once the snapshot drops the id');
  assert.equal(s.counts, '0 need you · 1 working · 0 idle');
  await page.close();
});

test('page: needs-force asks once more and retries with force and archive', opts, async () => {
  fake.calls.length = 0;
  fake.snapshot = snapshotOf([row(B, 'Busy one', 'busy', { pid: 200 })]);
  let n = 0;
  fake.end = () => (++n === 1 ? { status: 409, body: { ok: false, code: 'needs-force', status: 'busy' } } : { status: 200, body: { ok: true, code: 'ended', archived: true } });
  const page = await openPage();
  await page.until((s) => s.rows.includes(B), 'the busy row');
  await page.act(B, 'archive');
  await page.click(rowSel(B) + ' .confirm');
  await page.until((s) => !s.rows.includes(B), 'the row to leave after the retry');
  assert.deepEqual(endCalls(B).map((c) => c.query), ['?archive=1', '?force=1&archive=1']);
  await page.close();
});

test('page: a resumed archived session comes back only when it waits; busy stays put away until ⤒', opts, async () => {
  fake.calls.length = 0;
  fake.snapshot = snapshotOf([row(A, 'Spike', 'idle')]);
  fake.end = () => ({ status: 200, body: { ok: true, code: 'ended', archived: true } });
  const page = await openPage();
  await page.until((s) => s.rows.includes(A), 'the idle row');
  await page.act(A, 'archive');
  await page.click(rowSel(A) + ' .confirm');
  await page.until((s) => s.pendingEnd[A] && s.pendingEnd[A].kind === 'ended', 'the ended marker');

  // the same id resumes with a new pid before any snapshot dropped it: waiting shows up
  fake.snapshot = snapshotOf([row(A, 'Spike', 'waiting', { pid: 101, archived: true })]);
  let s = await page.until((x) => x.rows.includes(A) && x.statusWords.includes(A + '=needs you: permission prompt'), 'the resumed waiting row');
  assert.equal(s.pendingEnd[A], undefined, 'the ended marker cleared on the pid change');
  assert.ok(s.archivedSaid >= 1, 'its status says archived');
  assert.equal(s.counts, '1 need you · 0 working · 0 idle');

  // busy again: put away, listed under the toggle
  fake.snapshot = snapshotOf([row(A, 'Spike', 'busy', { pid: 101, archived: true })]);
  s = await page.until((x) => x.toggleArchived === 'Show 1 archived', 'the archived toggle');
  assert.ok(!s.rows.includes(A), 'busy archived row is hidden');
  assert.equal(s.counts, '0 need you · 0 working · 0 idle');
  await page.click('#toggleArchived');
  s = await page.until((x) => x.archivedList.includes(A), 'the revealed archived row');
  assert.ok(s.dimmed >= 1, 'the revealed row is dimmed');
  await page.act(A, 'unarchive');
  fake.snapshot = snapshotOf([row(A, 'Spike', 'busy', { pid: 101 })]);   // what the server holds after it
  s = await page.until((x) => x.rows.includes(A), 'the row back in its section after Unarchive');
  assert.deepEqual(fake.calls.filter((c) => c.path.startsWith('/api/unarchive/')).map((c) => c.path), ['/api/unarchive/' + A]);
  assert.equal(s.toggleArchived, null);
  await page.close();
});

test('page: clicking a board-archived search row waits for the restore, then copies and shows the restored path', opts, async () => {
  fake.calls.length = 0;
  fake.snapshot = snapshotOf([]);
  fake.search = { rows: [{ sessionId: P, title: 'Old spike', live: false, status: 'past', folder: 'x', cwd: 'C:\\x', path: 'C:\\t\\x\\p.jsonl', activityAt: ago(5000), archived: true, archivedBy: 'board', snippets: [] }] };
  fake.unarchive = () => ({ status: 200, body: { ok: true, restoredTo: 'C:\\p\\x\\p.jsonl' }, delayMs: 600 });
  const page = await openPage();
  await page.search('Old');
  let s = await page.until((x) => x.results.includes(P), 'the search row');
  assert.ok(s.archivedSaid >= 1, 'the search row says archived');
  await page.click(rowSel(P));
  await sleep(250);
  s = await page.sample();
  assert.equal(s.copied, null, 'nothing copied while the restore is pending');
  s = await page.until((x) => x.archivedSaid === 0, 'archived to go from its status after the unarchive reply');
  assert.deepEqual(fake.calls.filter((c) => c.path.startsWith('/api/unarchive/')).map((c) => c.path), ['/api/unarchive/' + P]);
  assert.equal(s.copied, 'claude --resume ' + P, 'the resume command was copied after the reply');
  assert.ok(s.paths.includes(P + '=C:\\p\\x\\p.jsonl'), 'the row carries the restored path: ' + JSON.stringify(s.paths));
  fake.search = { rows: [] };
  fake.unarchive = () => ({ status: 200, body: { ok: true, restoredTo: null } });
  await page.close();
});

test('page: a failed restore on a search row click copies nothing and shows the notice', opts, async () => {
  fake.calls.length = 0;
  fake.snapshot = snapshotOf([]);
  fake.search = { rows: [{ sessionId: P, title: 'Old spike', live: false, status: 'past', folder: 'x', cwd: 'C:\\x', path: 'C:\\t\\x\\p.jsonl', activityAt: ago(5000), archived: true, archivedBy: 'board', snippets: [] }] };
  fake.unarchive = () => ({ status: 500, body: { ok: false, error: 'a different file is already at C:\\p\\x\\p.jsonl; C:\\t\\x\\p.jsonl stays' } });
  const page = await openPage();
  await page.search('Old');
  await page.until((x) => x.results.includes(P), 'the search row');
  await page.click(rowSel(P));
  const s = await page.until((x) => x.notice !== null, 'the notice');
  assert.match(s.notice, /unarchive failed: a different file is already at/);
  assert.equal(s.copied, null, 'nothing copied');
  assert.ok(s.archivedSaid >= 1, 'the row stays archived');
  fake.search = { rows: [] };
  fake.unarchive = () => ({ status: 200, body: { ok: true, restoredTo: null } });
  await page.close();
});

test('page: a failed marker write shows ended, not archived on the row', opts, async () => {
  fake.calls.length = 0;
  fake.snapshot = snapshotOf([row(A, 'Spike', 'idle')]);
  fake.end = () => ({ status: 200, body: { ok: true, code: 'ended', archived: false, archiveError: 'EACCES' } });
  const page = await openPage();
  await page.until((s) => s.rows.includes(A), 'the idle row');
  await page.act(A, 'archive');
  await page.click(rowSel(A) + ' .confirm');
  const s = await page.until((x) => x.errorText !== null, 'the error text');
  assert.equal(s.errorText, 'ended, not archived: EACCES');
  await page.close();
});

test('page: ✕ is unchanged and posts without archive', opts, async () => {
  fake.calls.length = 0;
  fake.snapshot = snapshotOf([row(A, 'Spike', 'idle')]);
  fake.end = () => ({ status: 200, body: { ok: true, code: 'ended' } });
  const page = await openPage();
  await page.until((s) => s.rows.includes(A), 'the idle row');
  await page.act(A, 'end');
  let s = await page.until((x) => x.confirmText === 'End?', 'the end confirm to show');
  await page.click(rowSel(A) + ' .confirm');
  s = await page.until((x) => !x.rows.includes(A), 'the ended row to leave');
  assert.deepEqual(endCalls(A).map((c) => c.query), ['']);
  await page.close();
});

test('page: the usage strip names the signed-in account, org and plan on hover', opts, async () => {
  fake.calls.length = 0;
  fake.snapshot = snapshotOf([]);
  const page = await openPage();
  let s = await page.until((x) => x.acct !== null, 'the account in the strip');
  assert.equal(s.acct, 'dev@example.com');
  assert.match(s.acctTitle, /^Example · x · claude\.ai/);
  const snap = snapshotOf([]);
  snap.usage = { state: 'no-limits', at: Date.now(), ageSeconds: 0, available: false, windows: null, account: { loggedIn: false, authMethod: 'none', email: null }, accountError: null };
  fake.snapshot = snap;
  s = await page.until((x) => x.acct === 'not logged in', 'the logged-out line in the no-limits state');
  const snap2 = snapshotOf([]);
  snap2.usage = { state: 'error', at: Date.now(), ageSeconds: 0, available: true, windows: null, error: 'claude exited with 2', account: null, accountError: 'boom' };
  fake.snapshot = snap2;
  s = await page.until((x) => x.acct === null, 'no account line when none is known');
  await page.close();
});

test('page: an unseen answer shows the unseen status and counts on its section badge; opening it clears both', opts, async () => {
  fake.calls.length = 0;
  fake.snapshot = snapshotOf([row(A, 'Spike', 'idle', { unseen: true }), row(B, 'Old', 'idle')]);
  const page = await openPage();
  let s = await page.until((x) => x.rows.includes(A) && x.rows.includes(B), 'both rows');
  assert.equal(s.counts, '0 need you · 0 working · 1 unseen · 1 idle');
  assert.ok(s.statusWords.includes(A + '=answered, not opened'), JSON.stringify(s.statusWords));
  assert.ok(s.statusWords.includes(B + '=idle'));
  assert.deepEqual([s.sections[0].badge, s.sections[0].tone, s.sections[0].rows], ['1', 'unseen', [A, B]], 'the unseen row sorts first and counts on the badge');
  await page.click(rowSel(A));
  fake.snapshot = snapshotOf([row(A, 'Spike', 'idle'), row(B, 'Old', 'idle')]);
  s = await page.until((x) => x.statusWords.includes(A + '=idle') && fake.calls.some((c) => c.path === '/api/focus/' + A), 'the row idle after the click, and the open at the server');
  assert.ok(fake.calls.some((c) => c.method === 'POST' && c.path === '/api/focus/' + A), 'the open went to the server');
  assert.equal(s.counts, '0 need you · 0 working · 2 idle');
  assert.equal(s.sections[0].badge, null, 'the badge is gone');
  await page.close();
});

test('page: a click on an unseen row without a window copies the command and still marks it seen', opts, async () => {
  fake.calls.length = 0;
  fake.snapshot = snapshotOf([row(A, 'Spike', 'idle', { unseen: true, window: null })]);
  const page = await openPage();
  await page.until((x) => x.rows.includes(A), 'the unseen row');
  await page.click(rowSel(A));
  await page.until((x) => fake.calls.some((c) => c.path === '/api/seen/' + A), 'the seen call');
  const s = await page.sample();
  assert.equal(s.copied, 'claude --resume ' + A);
  await page.close();
});

const titleCalls = () => fake.calls.filter((c) => c.path.startsWith('/api/title/')).map((c) => c.path + (c.query || ''));

test('page (browser): ✎ asks for a suggestion, prefills the prompt, writes what you confirm and shows it; Escape writes nothing', opts, async () => {
  fake.calls.length = 0;
  fake.snapshot = snapshotOf([row(A, 'Spike', 'idle')]);
  const page = await openPage();
  await page.until((x) => x.rows.includes(A), 'the row');
  await page.eval('window.__promptAnswer = "Typed title"; true');
  await page.act(A, 'retitle');
  let s = await page.until((x) => x.titles.includes(A + '=Typed title'), 'the new title');
  assert.deepEqual(s.prompts.map((p) => p[1]), ['Suggested by model'], 'prefilled with the suggestion');
  assert.deepEqual(titleCalls(), ['/api/title/suggest/' + A, '/api/title/' + A + '?title=Typed%20title']);
  assert.equal(s.retitleBusy, 0, 'the button is free again');
  fake.calls.length = 0;
  await page.eval('window.__promptAnswer = null; true');
  await page.act(A, 'retitle');
  await page.until((x) => x.prompts.length === 2 && x.retitleBusy === 0, 'the prompt dismissed');
  assert.deepEqual(titleCalls(), ['/api/title/suggest/' + A], 'Escape: nothing written');
  await page.close();
});

test('page (browser): a running session answers 409; the title goes on the clipboard and the notice says to rename it in Claude Code; a failed write shows on the row', opts, async () => {
  fake.calls.length = 0;
  fake.snapshot = snapshotOf([row(A, 'Spike', 'idle')]);
  fake.title = () => ({ status: 409, body: { ok: false, code: 'claude-owned', message: 'the session is running' } });
  const page = await openPage();
  await page.until((x) => x.rows.includes(A), 'the row');
  await page.eval('window.__promptAnswer = "Mine"; true');
  await page.act(A, 'retitle');
  let s = await page.until((x) => x.notice !== null, 'the notice');
  assert.match(s.notice, /^rename it in Claude Code/);
  assert.deepEqual([s.copied, s.retitleBusy, s.titles], ['Mine', 0, [A + '=Spike']]);
  fake.title = () => ({ status: 500, body: { ok: false, code: 'failed', message: 'EACCES' } });
  await page.act(A, 'retitle');
  s = await page.until((x) => x.errorText !== null, 'the failure on the row');
  assert.equal(s.errorText, 'rename failed: EACCES');
  fake.suggest = () => ({ status: 502, body: { ok: false, code: 'failed', message: 'model not available' } });
  fake.title = titleWritten;
  await page.eval('window.__prompts = []; true');
  await page.act(A, 'retitle');
  s = await page.until((x) => x.prompts.length === 1, 'the prompt without a suggestion');
  assert.deepEqual([s.prompts[0][1], /no suggestion: model not available/.test(s.prompts[0][0])], ['Spike', true], 'prefilled with the current title');
  fake.suggest = () => ({ status: 200, body: { ok: true, title: 'Suggested by model' } });
  await page.close();
});

test('page (browser): an ended session in the search results has ✎ too', opts, async () => {
  fake.calls.length = 0;
  fake.snapshot = snapshotOf([]);
  fake.search = { rows: [{ sessionId: P, title: 'Old spike', live: false, status: 'past', folder: 'x', cwd: 'C:\\x', path: 'C:\\t\\x\\p.jsonl', activityAt: ago(5000), snippets: [] }] };
  const page = await openPage();
  await page.search('Old');
  await page.until((x) => x.results.includes(P), 'the search row');
  await page.eval('window.__promptAnswer = "Ended name"; true');
  await page.act(P, 'retitle');
  await page.until(() => titleCalls().length === 2, 'suggest and write');
  assert.deepEqual(titleCalls(), ['/api/title/suggest/' + P, '/api/title/' + P + '?title=Ended%20name']);
  fake.search = { rows: [] };
  await page.close();
});

test('page: a row archived in Claude Code is put away without ⤒, its chip says so, and a click opens it without unarchiving', opts, async () => {
  fake.calls.length = 0;
  fake.snapshot = snapshotOf([row(A, 'Spike', 'idle', { archived: true, archivedBy: 'claude-code' }), row(B, 'Board one', 'idle', { pid: 200, archived: true, archivedBy: 'board' })]);
  const page = await openPage();
  let s = await page.until((x) => x.toggleArchived === 'Show 2 archived', 'both rows put away');
  await page.click('#toggleArchived');
  s = await page.until((x) => x.archivedList.includes(A) && x.archivedList.includes(B), 'the revealed rows');
  assert.ok(s.archivedWords.includes(A + '=archived in Claude Code'), JSON.stringify(s.archivedWords));
  assert.ok(s.archivedWords.includes(B + '=archived here'));
  assert.deepEqual([(await page.menu(A)).includes('unarchive'), (await page.menu(B)).includes('unarchive')], [false, true], 'Unarchive only in the menu of the board-archived row');
  await page.click(rowSel(A));
  await page.until((x) => fake.calls.some((c) => c.path === '/api/focus/' + A), 'the open of the Claude Code row');
  assert.ok(!fake.calls.some((c) => c.path.startsWith('/api/unarchive/')), 'no unarchive for a Claude Code archive');
  await page.click(rowSel(B));
  await page.until((x) => fake.calls.some((c) => c.path === '/api/unarchive/' + B), 'the live board-archived row still unarchives on a click');
  await page.close();
});

test('page: ⤒ on a row archived in both places keeps the Claude Code chip and leaves the row put away', opts, async () => {
  fake.calls.length = 0;
  fake.snapshot = snapshotOf([row(A, 'Spike', 'idle', { archived: true, archivedBy: 'both' })]);
  const page = await openPage();
  await page.until((x) => x.toggleArchived === 'Show 1 archived', 'the row put away');
  await page.click('#toggleArchived');
  let s = await page.until((x) => x.archivedList.includes(A), 'the revealed row');
  assert.ok(s.archivedWords.includes(A + '=archived here and in Claude Code'), JSON.stringify(s.archivedWords));
  await page.act(A, 'unarchive');
  fake.snapshot = snapshotOf([row(A, 'Spike', 'idle', { archived: true, archivedBy: 'claude-code' })]);   // what the server holds after it
  s = await page.until((x) => x.archivedWords.includes(A + '=archived in Claude Code'), 'its status after Unarchive');
  assert.ok(s.archivedList.includes(A), 'still put away: Claude Code holds its own flag');
  assert.equal((await page.menu(A)).includes('unarchive'), false, 'no Unarchive left in its menu');
  await page.close();
});

test('page: an archive whose move failed shows the notice after the row has left', opts, async () => {
  fake.calls.length = 0;
  fake.snapshot = snapshotOf([row(A, 'Spike', 'idle')]);
  fake.end = () => { fake.snapshot = snapshotOf([]); return { status: 200, body: { ok: true, code: 'ended', archived: true, moved: false, moveError: 'running again under pid 5' } }; };
  const page = await openPage();
  await page.until((x) => x.rows.includes(A), 'the idle row');
  await page.act(A, 'archive');
  await page.click(rowSel(A) + ' .confirm');
  const s = await page.until((x) => x.notice !== null && !x.rows.includes(A), 'the notice with the row gone');
  assert.equal(s.notice, 'archived; transcript not moved: running again under pid 5');
  fake.end = () => ({ status: 200, body: { ok: true, code: 'ended' } });
  await page.close();
});

// -- session id and details --------------------------------------------------------------

test('page: every row shows the first 8 characters of its id, and a click copies the full id without opening the row; Details folds out status, full id, start, pid, window, context and transcript, where a click on a value copies it; no resume copy', opts, async () => {
  fake.calls.length = 0;
  fake.snapshot = snapshotOf([row(A, 'Spike', 'idle', { startedAt: new Date(2026, 10, 9, 13, 5).getTime(), transcriptPath: 'C:\\p\\x\\' + A + '.jsonl', window: { id: 4, label: 'webapp' } })]);
  const page = await openPage();
  let s = await page.until((x) => x.rows.includes(A), 'the row');
  assert.deepEqual([s.sids, s.details, s.copyButtons], [[A + '=' + A.slice(0, 8)], [], 0]);
  await page.click(rowSel(A) + ' .sid');
  s = await page.until((x) => x.copied === A, 'the full id copied');
  assert.deepEqual(s.details, [], 'the id click folds out nothing');
  assert.equal(fake.calls.filter((c) => /^\/api\/(focus|seen)\//.test(c.path)).length, 0, 'the id click does not open the session');
  await page.act(A, 'details');
  s = await page.until((x) => x.details.length === 1, 'the details line');
  assert.equal(s.details[0], A + '=statusidle 1mid' + A + 'started2026-11-09 13:05 · pid100 · windowwebappcontext1.0k of 100k (1%)transcriptC:\\p\\x\\' + A + '.jsonl');
  await page.eval('window.__copied = null; true');
  await page.click(rowSel(A) + ' .details .copyval');
  s = await page.until((x) => x.copied === A, 'the id in the details copied');
  await page.click(rowSel(A) + ' .details div:last-child .copyval');
  s = await page.until((x) => x.copied === 'C:\\p\\x\\' + A + '.jsonl', 'the transcript path copied');
  assert.equal(fake.calls.filter((c) => /^\/api\/(focus|seen)\//.test(c.path)).length, 0, 'copying never opens the session');
  await page.act(A, 'details');
  s = await page.until((x) => x.details.length === 0, 'folded again');
  await page.close();
});

test('page: a running session shows the short name Claude Code gives it in place of the id, and a click copies the name; without a name, with the id as its name, or with its title as its name, a row keeps the 8 characters of its id; a long name is cut', opts, async () => {
  fake.calls.length = 0;
  const LONG = 'illerpark-kauf-and-a-much-longer-folder-name-d3';
  fake.snapshot = snapshotOf([
    row(A, 'Spike', 'idle', { name: 'cuvis-ai-8f', activityAt: ago(1) }),
    row(B, 'Other', 'idle', { pid: 200, name: B.slice(0, 8), activityAt: ago(2) }),
    row(C, 'Renamed in the CLI', 'idle', { pid: 300, name: 'Renamed in the CLI', activityAt: ago(3) }),
    row(D, 'Far away', 'idle', { pid: 400, name: LONG, activityAt: ago(4) }),
  ], Object.assign({ ended: [ended(F, 'Ended', { activityAt: ago(9) })] }, auto));
  const page = await openPage();
  let s = await page.until((x) => x.rows.length === 5, 'the rows');
  assert.deepEqual(s.sids.slice().sort(), [A + '=cuvis-ai-8f', B + '=' + B.slice(0, 8), C + '=' + C.slice(0, 8), D + '=' + LONG, F + '=' + F.slice(0, 8)].sort());
  assert.match(await page.eval('document.querySelector(' + JSON.stringify(rowSel(A) + ' .sid') + ').title'), new RegExp(A), 'the full id in its tooltip');
  await page.click(rowSel(A) + ' .sid');
  s = await page.until((x) => x.copied === 'cuvis-ai-8f', 'the name copied');
  await page.click(rowSel(B) + ' .sid');
  s = await page.until((x) => x.copied === B, 'the full id copied where the id shows');
  // the folder part is cut, never the two hex at its end: they tell one session of a folder from the next
  const cut = (id) => page.eval('(function () { var e = document.querySelector(' + JSON.stringify(rowSel(id) + ' .sid') + '); var np = e.querySelector(".np"), ns = e.querySelector(".ns");'
    + ' return { width: Math.round(e.getBoundingClientRect().width), cut: np ? np.scrollWidth > np.clientWidth : null, overflow: np ? getComputedStyle(np).textOverflow : null, end: ns ? ns.textContent : null, endShown: ns ? ns.scrollWidth <= ns.clientWidth + 1 && ns.getBoundingClientRect().width > 0 : null }; })()');
  const long = await cut(D);
  assert.deepEqual([long.width <= 96, long.cut, long.overflow, long.end, long.endShown], [true, true, 'ellipsis', '-d3', true], JSON.stringify(long));
  const short = await cut(A);
  assert.deepEqual([short.cut, short.end, short.endShown], [false, '-8f', true], 'a name that fits is shown whole: ' + JSON.stringify(short));
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 300, height: 800, deviceScaleFactor: 1, mobile: false }, page.sessionId);
  await sleep(200);
  const narrow = await cut(A);
  assert.deepEqual([narrow.end, narrow.endShown, narrow.width <= 74], ['-8f', true, true], 'in a narrow side bar the end still shows: ' + JSON.stringify(narrow));
  await page.close();
});

test('page: a search row shows its id too, and its details carry the transcript path', opts, async () => {
  fake.calls.length = 0;
  fake.snapshot = snapshotOf([]);
  fake.search = { rows: [{ sessionId: P, title: 'Old spike', live: false, status: 'past', folder: 'x', cwd: 'C:\\x', path: 'C:\\t\\x\\p.jsonl', activityAt: ago(5000), snippets: [] }] };
  const page = await openPage();
  await page.search('Old');
  let s = await page.until((x) => x.results.includes(P), 'the search row');
  assert.ok(s.sids.includes(P + '=' + P.slice(0, 8)));
  assert.equal(s.copyButtons, 0, 'no resume copy on a search row either');
  await page.act(P, 'details');
  s = await page.until((x) => x.details.length === 1, 'the details line');
  assert.ok(s.details[0].includes('transcriptC:\\t\\x\\p.jsonl'), s.details[0]);
  assert.equal(s.details[0].includes('pid'), false, 'no process for a past row');
  fake.search = { rows: [] };
  await page.close();
});

test('page: the filter takes an id as Claude Code shows it ("Session f8005c0d") or bare', opts, async () => {
  fake.calls.length = 0;
  fake.snapshot = snapshotOf([row(A, 'Spike', 'idle'), row(B, 'Other', 'idle', { pid: 200 })]);
  const page = await openPage();
  await page.until((x) => x.rows.length === 2, 'both rows');
  await page.type('Session ' + B.slice(0, 8));
  let s = await page.until((x) => x.rows.length === 1, 'filtered by the id');
  assert.deepEqual(s.rows, [B]);
  await page.type(A.slice(0, 8).toUpperCase());
  s = await page.until((x) => x.rows.length === 1 && x.rows[0] === A, 'bare id, any case');
  await page.type('Session board');
  s = await page.until((x) => x.rows.length === 0, 'not an id: an ordinary query');
  await page.close();
});

// -- ended sessions (Claude Code's list per window) -----------------------------------------

const ended = (sessionId, title, extra) => Object.assign({ sessionId, status: 'ended', live: false, title, lastPrompt: null, cwd: 'C:\\code\\x', transcriptPath: 'C:\\p\\x\\' + sessionId + '.jsonl', path: 'C:\\p\\x\\' + sessionId + '.jsonl', folder: 'C--code-x', activityAt: ago(60), workingSince: null, lockSlot: null, hasTranscript: true, archived: false, window: { id: 1, label: 'x' } }, extra);
const searchCalls = () => fake.calls.filter((c) => c.path === '/api/search').map((c) => new URLSearchParams(c.query).get('q') + ':' + new URLSearchParams(c.query).get('content'));

test('page: a window section shows its ended, unarchived sessions after the running ones, newest first, with "+ N ended" on the head; ⤓ archives one and it leaves', opts, async () => {
  fake.calls.length = 0;
  fake.snapshot = snapshotOf([row(A, 'Running one', 'idle')], { ended: [ended(C, 'Older ended', { activityAt: ago(3000) }), ended(B, 'Recent ended', { activityAt: ago(25) }), ended(D, null, { activityAt: ago(90), lastPrompt: 'no title yet', window: { id: 2, label: 'other' } })], order: { show: 'all' }, thisWindowId: 1 });
  const page = await openPage();
  let s = await page.until((x) => x.sections.length === 2 && x.endedRows.length === 3, 'both sections');
  assert.deepEqual(s.sections[0].rows, [A, B, C], 'running first, then ended newest first');
  assert.deepEqual(s.heads, ['1 + 2 ended', '0 + 1 ended'], 'a window with only ended sessions gets its section');
  assert.equal(s.statusWords.find((w) => w.startsWith(B)), B + '=ended');
  assert.equal(s.showSwitch, 'all');
  assert.equal(s.counts, '0 need you · 0 working · 1 idle', 'the counts strip counts running sessions only');
  await page.act(B, 'archivepast');
  s = await page.until((x) => !x.endedRows.includes(B), 'gone at once');
  await page.until(() => fake.calls.some((c) => c.method === 'POST' && c.path === '/api/archive/' + B), 'the POST');
  fake.snapshot = snapshotOf([row(A, 'Running one', 'idle')], { ended: [ended(C, 'Older ended', { activityAt: ago(3000) }), ended(D, null, { activityAt: ago(90), window: { id: 2, label: 'other' } })], order: { show: 'all' }, thisWindowId: 1 });
  await sleep(600);
  s = await page.sample();
  assert.equal(s.endedRows.includes(B), false, 'and stays gone');
  fake.archive = () => ({ status: 409, body: { ok: false, code: 'running', message: 'the session is running; end it first' } });
  await page.act(C, 'archivepast');
  s = await page.until((x) => x.notice !== null && x.endedRows.includes(C), 'back with the notice');
  assert.equal(s.notice, 'archive failed: the session is running; end it first');
  fake.archive = () => ({ status: 200, body: { ok: true, moved: true } });
  await page.close();
});

test('page: the switch "running" hides the ended rows and a section that only had ended rows; "all" brings them back', opts, async () => {
  fake.calls.length = 0;
  const snap = (show) => snapshotOf([row(A, 'Running one', 'idle')], { ended: [ended(B, 'Recent ended'), ended(D, 'Other window', { window: { id: 2, label: 'other' } })], order: { show } });
  fake.snapshot = snap('all');
  const page = await openPage();
  let s = await page.until((x) => x.endedRows.length === 2, 'ended rows');
  await page.click('#showMode button[data-show="running"]');
  s = await page.until((x) => x.endedRows.length === 0, 'hidden at once');
  assert.deepEqual([s.sections.length, s.showSwitch, s.heads], [1, 'running', ['1']]);
  await page.until(() => fake.calls.some((c) => c.path === '/api/order/show' && c.query === '?show=running'), 'the POST');
  fake.snapshot = snap('running');
  await sleep(600);
  s = await page.sample();
  assert.deepEqual([s.endedRows.length, s.showSwitch], [0, 'running'], 'the snapshot agrees');
  await page.click('#showMode button[data-show="all"]');
  s = await page.until((x) => x.endedRows.length === 2, 'back');
  fake.snapshot = snap('all');
  await page.close();
});

test('page: with "running" an ended row that was running when its window closed (kept) stays in its section, with the rail, its lock and its place, and a plain ended row does not; ⤓ on it archives; "auto" lists both kinds', opts, async () => {
  fake.calls.length = 0;
  const running = [row(A, 'Running one', 'idle', { activityAt: ago(5) })];
  const kept = ended(B, 'Was open at the restart', { kept: true, activityAt: ago(1), lockSlot: 1 });
  const plain = ended(C, 'Ended long ago', { kept: false, activityAt: ago(500) });
  const keptElsewhere = ended(D, 'Was open in the other window', { kept: true, window: { id: 2, label: 'other' } });
  fake.snapshot = snapshotOf(running, { ended: [kept, plain, keptElsewhere], order: { show: 'running' } });
  const page = await openPage();
  let s = await page.until((x) => x.endedRows.length === 2, 'the kept rows');
  assert.deepEqual(s.endedRows.slice().sort(), [B, D].sort(), 'the plain ended row is hidden, as before');
  assert.deepEqual(s.sections.map((x) => [x.label, x.rows]), [['other', [D]], ['x', [A, B]]], 'each in its window; the locked one at its place, below a card with an older last message');
  assert.deepEqual(s.heads, ['0 + 1 ended', '1 + 1 ended']);
  assert.deepEqual(s.locked, [B], 'it kept its lock');
  assert.equal(await page.eval('document.querySelectorAll(' + JSON.stringify(rowSel(B) + ' .handle, ' + rowSel(D) + ' .handle') + ').length'), 2, 'a kept row has the grip like any row with a place');
  assert.deepEqual([s.lights.find((l) => l.startsWith(B)), s.statusWords.find((l) => l.startsWith(B))], [B + '=kept', B + '=kept'], 'its light is the ring of a kept row');
  assert.match(s.statusLines.find((l) => l.startsWith(B)) || '', /running when its window closed/, 'its status says why an ended row shows here');
  assert.match(await page.eval('document.querySelector(\'#showMode button[data-show="running"]\').title'), /window closed/, 'and so does the switch');
  await page.act(B, 'archivepast');
  s = await page.until((x) => !x.endedRows.includes(B), 'gone at once');
  await page.until(() => fake.calls.some((c) => c.method === 'POST' && c.path === '/api/archive/' + B), 'the POST');
  fake.snapshot = snapshotOf(running, { ended: [plain, keptElsewhere], order: { show: 'running' } });
  await page.click('#showMode button[data-show="auto"]');
  s = await page.until((x) => x.endedRows.length === 2, 'auto');
  assert.deepEqual(s.endedRows.slice().sort(), [C, D].sort(), 'auto lists every ended row, kept or not');
  fake.snapshot = snapshotOf(running, { ended: [plain, keptElsewhere], order: { show: 'auto' } });
  await page.close();
});

test('page (webview): a click on a kept card with "running" asks the host to resume it, with its transcript and its folder', opts, async () => {
  const page = await openWebviewPage(snapshotOf([row(A, 'Running one', 'idle')], { ended: [ended(B, 'Was open at the restart', { kept: true })], order: { show: 'running' } }));
  await page.until((x) => x.endedRows.length === 1, 'the kept row');
  await page.click(rowSel(B));
  const s = await page.until((x) => x.posted.some((m) => m.type === 'openPast'), 'the open');
  assert.deepEqual(s.posted.filter((m) => m.type === 'openPast'), [{ type: 'openPast', sessionId: B, path: 'C:\\p\\x\\' + B + '.jsonl', cwd: 'C:\\code\\x' }]);
  await page.close();
});

test('page: typing filters running and ended rows and, after a pause, searches every session by title once; the results skip what the board shows; Enter searches titles too while the content toggle is off', opts, async () => {
  fake.calls.length = 0;
  fake.snapshot = snapshotOf([row(A, 'Parser running', 'idle')], { ended: [ended(B, 'Parser ended'), ended(C, 'Unrelated')], order: { show: 'all' } });
  fake.search = { rows: [
    { sessionId: B, title: 'Parser ended', live: false, status: 'past', folder: 'x', cwd: 'C:\\x', path: 'C:\\t\\b.jsonl', activityAt: ago(60), snippets: [] },
    { sessionId: P, title: 'Parser from another repo', live: false, status: 'past', folder: 'y', cwd: 'C:\\y', path: 'C:\\t\\p.jsonl', activityAt: ago(5000), snippets: [] },
  ] };
  const page = await openPage();
  await page.until((x) => x.rows.length === 3, 'the rows');
  await page.type('P');
  await page.type('Pa');
  await page.type('Parser');
  let s = await page.until((x) => x.results.length === 1, 'the search results');
  assert.deepEqual(s.rows, [A, B], 'the filter keeps the running and the ended match');
  assert.deepEqual(s.results, [P], 'only what the board does not show');
  assert.deepEqual(searchCalls(), ['Parser:0'], 'one title search after the pause, none per keystroke, none for one letter');
  assert.match(s.filterline, /^Filter “Parser”: 2 of 3 sessions/);
  await page.eval('document.getElementById("q").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); true');
  await page.until(() => searchCalls().length === 2, 'Enter');
  assert.deepEqual(searchCalls(), ['Parser:0', 'Parser:0'], 'Enter searches titles only: the text needs the content toggle');
  fake.search = { rows: [] };
  await page.close();
});

const enterIn = (page) => page.eval('document.getElementById("q").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); true');
// Alt+C in the box; answers whether the key went on (false: the board took it, so the box gets no character)
const altCIn = (page) => page.eval('document.getElementById("q").dispatchEvent(new KeyboardEvent("keydown", { key: "c", code: "KeyC", altKey: true, bubbles: true, cancelable: true }))');

test('page: the content toggle beside the search box lets a search read the text: off at load; on, it searches again with the text and Enter reads the text; Alt+C in the box turns it off and searches titles again', opts, async () => {
  fake.calls.length = 0;
  fake.snapshot = snapshotOf([row(A, 'Parser running', 'idle')]);
  fake.search = { rows: [] };
  const page = await openPage();
  await page.until((x) => x.rows.length === 1, 'the row');
  const pressed = () => page.eval('document.getElementById("qText").getAttribute("aria-pressed")');
  assert.equal(await pressed(), 'false', 'off at load');
  await page.click('#qText');
  assert.equal(await pressed(), 'true', 'a click turns it on');
  await sleep(300);
  assert.deepEqual(searchCalls(), [], 'with an empty box it only switches');
  await page.click('#qText');
  assert.equal(await pressed(), 'false', 'and off again');
  const heading = async (re) => {                            // the results heading once it says what it read
    const t0 = Date.now();
    let h = '';
    while (!re.test(h = await page.eval('document.getElementById("h-results").textContent')) && Date.now() - t0 < 5000) await sleep(50);
    return h;
  };
  await page.type('Parser');
  await page.until(() => searchCalls().length === 1, 'the title search after the pause');
  assert.match(await heading(/^Search results in titles \(/), /^Search results in titles \(/, 'the heading says the search read the titles');
  await page.click('#qText');
  await page.until(() => searchCalls().length === 2, 'the search again, now with the text');
  assert.match(await heading(/^Search results in titles and text \(/), /^Search results in titles and text \(/, 'with the switch on it says the text was read too');
  await enterIn(page);
  await page.until(() => searchCalls().length === 3, 'Enter');
  assert.deepEqual(searchCalls(), ['Parser:0', 'Parser:1', 'Parser:1'], 'on: the switch and Enter read the text');
  assert.equal(await altCIn(page), false, 'the board takes Alt+C, so nothing is typed into the box');
  await page.until(() => searchCalls().length === 4, 'Alt+C');
  assert.equal(await pressed(), 'false', 'Alt+C turns it off');
  await enterIn(page);
  await page.until(() => searchCalls().length === 5, 'Enter again');
  assert.deepEqual(searchCalls().slice(3), ['Parser:0', 'Parser:0'], 'off: titles only again');
  assert.match(await heading(/^Search results in titles \(/), /^Search results in titles \(/, 'and the heading says so again');
  fake.search = { rows: [], rgAvailable: false };            // the switch on, but this machine has no ripgrep
  await page.click('#qText');
  await page.until(() => searchCalls().length === 6, 'the search with the text asked');
  const t0 = Date.now();
  while (!/ripgrep \(rg\) not found/.test(await page.eval('document.getElementById("l-results").textContent')) && Date.now() - t0 < 5000) await sleep(50);
  assert.match(await page.eval('document.getElementById("h-results").textContent'), /^Search results in titles \(/, 'without ripgrep only the titles were read, and the heading says that');
  fake.search = { rows: [] };
  await page.close();
});

test('page (webview): the search message reads the text only with the content toggle on', opts, async () => {
  const page = await openWebviewPage(snapshotOf([row(A, 'Parser running', 'idle')]));
  const searches = (s) => s.posted.filter((m) => m.type === 'search').map((m) => m.query + ':' + m.content);
  await page.eval('(function () { var q = document.getElementById("q"); q.value = "Parser"; q.dispatchEvent(new Event("input")); return true; })()');
  await page.until((x) => searches(x).length === 1, 'the title search after the pause');
  await enterIn(page);
  await page.until((x) => searches(x).length === 2, 'Enter');
  await page.click('#qText');
  const s = await page.until((x) => searches(x).length === 3, 'the switch');
  assert.deepEqual(searches(s), ['Parser:false', 'Parser:false', 'Parser:true']);
  await page.close();
});

test('page: a row without a title is headed by its last prompt, else "Untitled"; its agent name is in its details, where a click copies it without opening the row', opts, async () => {
  fake.calls.length = 0;
  fake.snapshot = snapshotOf([row(A, null, 'idle', { name: 'cuvis-ai-37' }), row(B, null, 'idle', { pid: 200, name: 'cuvis-ai-38', lastPrompt: 'fix the flaky test' })]);
  const page = await openPage();
  let s = await page.until((x) => x.rows.length === 2, 'the rows');
  assert.deepEqual(s.titles.sort(), [A + '=Untitled', B + '=fix the flaky test'].sort());
  await page.act(A, 'details');
  await page.act(B, 'details');
  s = await page.until((x) => x.agents.length === 2, 'both details');
  assert.deepEqual(s.agents.sort(), [A + '=cuvis-ai-37', B + '=cuvis-ai-38'].sort());
  await page.click(rowSel(A) + ' .details [data-key="agent name"]');
  s = await page.until((x) => x.copied === 'cuvis-ai-37', 'the name copied');
  assert.equal(fake.calls.filter((c) => /^\/api\/(focus|seen)\//.test(c.path)).length, 0, 'copying does not open the session');
  await page.close();
});

test('page: the switch offers auto, running and all; auto shows ended rows but no archived ones; all adds the archived ones after the placed rows (their status says archived, Unarchive only where the board archived, no Archive, no grip) and moves a running archived row into its section; the head counts all three', opts, async () => {
  fake.calls.length = 0;
  const runningArchived = row(C, 'Archived but running', 'idle', { pid: 300, archived: true, archivedBy: 'board' });
  const archivedEnded = [
    ended(D, 'Archived in Claude', { activityAt: ago(30), archived: true, archivedBy: 'claude-code' }),
    ended(E, 'Archived here', { activityAt: ago(90), archived: true, archivedBy: 'board' }),
  ];
  const snap = (show) => snapshotOf([row(A, 'Running one', 'idle'), runningArchived], { ended: [ended(B, 'Recent ended', { activityAt: ago(20) })], archivedEnded: show === 'all' ? archivedEnded : [], order: { show } });
  fake.snapshot = snap('auto');
  const page = await openPage();
  let s = await page.until((x) => x.endedRows.length === 1, 'the auto view');
  assert.deepEqual(await page.eval('Array.prototype.map.call(document.querySelectorAll("#showMode button"), function (b) { return b.getAttribute("data-show"); })'), ['auto', 'running', 'all']);
  assert.deepEqual([s.showSwitch, s.archivedInSections, s.archivedGroup, s.heads, s.sortSwitch], ['auto', [], true, ['1 + 1 ended'], false], 'the running archived row waits in the bottom group; the order switch is gone');
  await page.click('#showMode button[data-show="all"]');
  await page.until(() => fake.calls.some((c) => c.path === '/api/order/show' && c.query === '?show=all'), 'the POST');
  fake.snapshot = snap('all');
  s = await page.until((x) => x.archivedInSections.length === 3, 'the archived rows');
  assert.deepEqual(s.sections[0].rows, [A, B, C, D, E], 'the placed rows (running and ended), then archived newest first (the running archived row by its time)');
  assert.deepEqual([s.handles, s.placed], [2, 2], 'only the two placed rows carry a grip: an archived row has no place');
  assert.deepEqual([s.showSwitch, s.archivedGroup, s.heads], ['all', false, ['1 + 1 ended + 3 archived']]);
  assert.ok(s.archivedSaid >= 3, 'each archived row says so in its status');
  const menuD = await page.menu(D), menuE = await page.menu(E);
  assert.equal(menuD.includes('unarchive'), false, 'Claude Code\'s archive is unarchived there');
  assert.equal(menuE.includes('unarchive'), true);
  assert.deepEqual([menuE.includes('archive'), menuE.includes('archivepast')], [false, false], 'no Archive on an archived row');
  await page.click('#showMode button[data-show="running"]');
  s = await page.until((x) => x.endedRows.length === 0 && x.archivedInSections.length === 0, 'running hides both at once');
  fake.snapshot = snapshotOf([]);
  await page.close();
});

// -- sections, badges and muting ------------------------------------------------------------

const C = 'dddddddd-4444-4444-8444-444444444444';
const D = 'eeeeeeee-5555-4555-8555-555555555555';
const E = 'ffffffff-6666-4666-8666-666666666666';
const win = (id, label) => ({ window: { id, label } });
const muteCalls = () => fake.calls.filter((c) => /^\/api\/(un)?mute\//.test(c.path)).map((c) => c.path);
/** Read a row's menu (opened and closed each time) until it offers what `pred` wants. */
async function menuUntil(page, sid, pred, what) {
  const start = Date.now();
  let items = null;
  while (Date.now() - start < 15000) { items = await page.menu(sid); if (pred(items)) return items; await sleep(150); }
  throw new Error('timed out waiting for ' + what + '; last menu: ' + JSON.stringify(items));
}

test('page: one section per window, this window first, then by activity, Elsewhere last; the badge counts waiting and unseen', opts, async () => {
  fake.calls.length = 0;
  fake.snapshot = snapshotOf([
    row(A, 'Alpha idle', 'idle', win(1, 'alpha')),
    row(B, 'Beta unseen', 'idle', Object.assign({ unseen: true }, win(2, 'beta'))),
    row(C, 'Gamma waits', 'waiting', win(3, 'gamma')),
    row(E, 'Gamma old idle', 'idle', Object.assign({ activityAt: ago(30) }, win(3, 'gamma'))),
    row(D, 'Nowhere', 'idle', { window: null }),
  ], { thisWindowId: 2 });
  const page = await openPage();
  const s = await page.until((x) => x.sections.length === 4, 'four sections');
  assert.deepEqual(s.sections.map((sec) => sec.key), ['w2', 'w3', 'w1', 'none']);
  assert.deepEqual(s.sections.map((sec) => sec.label), ['beta', 'gamma', 'alpha', 'Elsewhere']);
  assert.deepEqual(s.sections.map((sec) => sec.here), [true, false, false, false]);
  assert.deepEqual(s.sections.map((sec) => [sec.badge, sec.tone]), [['1', 'unseen'], ['1', 'wait'], [null, null], [null, null]]);
  assert.deepEqual(s.sections[1].rows, [C, E], 'waiting before idle inside a section');
  assert.deepEqual(s.sections.map((sec) => sec.expanded), ['true', 'true', 'true', 'true']);
  assert.deepEqual(s.sections.map((sec) => sec.groups), [0, 0, 0, 0], 'no nested groups');
  assert.equal(s.counts, '1 need you · 0 working · 1 unseen · 3 idle');
  assert.equal(s.title, '(1) Sessions');
  assert.equal(s.lineOverflow, 0, 'every row fits its one line');
  await page.close();
});

test('page: Mute in its menu mutes a row in place at once and posts /api/mute; Unmute unmutes it', opts, async () => {
  fake.calls.length = 0;
  fake.snapshot = snapshotOf([row(A, 'Spike', 'idle'), row(B, 'Other', 'idle', { pid: 200 })]);
  const page = await openPage();
  await page.until((x) => x.rows.includes(A), 'the row');
  await page.act(A, 'mute');
  let s = await page.until((x) => x.mutedRows.includes(A), 'muted at once');
  assert.deepEqual([s.sections[0].rows, s.muteMarks, s.sections[0].n], [[A, B], 1, '2'], 'still in its section, with the muted mark');
  assert.ok((await page.menu(A)).includes('unmute:off'), 'its menu item waits until a snapshot agrees');
  await page.until(() => muteCalls().length === 1, 'the POST');
  assert.deepEqual(muteCalls(), ['/api/mute/' + A]);
  fake.snapshot = snapshotOf([row(A, 'Spike', 'idle', { muted: true }), row(B, 'Other', 'idle', { pid: 200 })]);
  await menuUntil(page, A, (items) => items.includes('unmute'), 'the snapshot to agree and Unmute to be free');
  s = await page.sample();
  assert.deepEqual(s.mutedRows, [A]);
  await page.act(A, 'unmute');
  s = await page.until((x) => x.mutedRows.length === 0, 'unmuted at once');
  await page.until(() => muteCalls().length === 2, 'the second POST');
  assert.deepEqual(muteCalls(), ['/api/mute/' + A, '/api/unmute/' + A]);
  fake.snapshot = snapshotOf([row(A, 'Spike', 'idle'), row(B, 'Other', 'idle', { pid: 200 })]);
  await page.until((x) => x.muteMarks === 0, 'the mark gone');
  await menuUntil(page, A, (items) => items.includes('mute'), 'settled');
  await sleep(1800);                                         // the "unmuted" flash gives the age back
  s = await page.sample();
  assert.equal(s.lineOverflow, 0, 'the row still fits its one line');
  await page.close();
});

test('page: a failed /api/mute drops the pending state, the flag returns and the notice says why', opts, async () => {
  fake.calls.length = 0;
  fake.snapshot = snapshotOf([row(A, 'Spike', 'idle')]);
  fake.mute = () => ({ status: 500, body: { ok: false, error: 'EACCES: permission denied' } });
  const page = await openPage();
  await page.until((x) => x.rows.includes(A), 'the row');
  await page.act(A, 'mute');
  const s = await page.until((x) => x.notice !== null && x.mutedRows.length === 0, 'unmuted again with the notice');
  assert.equal(s.notice, 'mute failed: EACCES: permission denied');
  assert.ok((await page.menu(A)).includes('mute'), 'Mute is free again');
  fake.mute = () => ({ status: 200, body: { ok: true, muted: true } });
  await page.close();
});

test('page: a waiting muted row stays in its section in the waiting colour but counts nowhere: not in the section badge, the strip or the title; an archived muted row stays under Archived', opts, async () => {
  fake.calls.length = 0;
  fake.snapshot = snapshotOf([row(A, 'Spike', 'waiting', { muted: true }), row(B, 'Old', 'idle', { pid: 200, muted: true, archived: true, archivedBy: 'board' }), row(C, 'Plain', 'idle', { pid: 300 })]);
  const page = await openPage();
  const s = await page.until((x) => x.sections[0] && x.toggleArchived !== null, 'the section and the archived toggle');
  assert.deepEqual(s.sections[0].rows, [A, C], 'in its place: the two share the time of their last message, so the id decides, not the waiting');
  assert.deepEqual([s.sections[0].badge, s.sections[0].tone], [null, null], 'the section badge leaves the muted row out');
  assert.equal(s.toggleArchived, 'Show 1 archived', 'archived wins over muted');
  assert.equal(s.counts, '0 need you · 0 working · 1 idle', 'the waiting muted row counts nowhere');
  assert.equal(s.title, 'Sessions');
  assert.equal(s.statusWords.find((w) => w.startsWith(A)), A + '=needs you: permission prompt', 'it still says what it waits for');
  await page.close();
});

test('page: muted: no Notification for a muted row that starts waiting or finishes, none when it is unmuted, one for a new waiting row and one for a finished answer', opts, async () => {
  fake.calls.length = 0;
  fake.snapshot = snapshotOf([row(A, 'Spike', 'idle'), row(B, 'Other', 'idle', { pid: 200 }), row(C, 'Third', 'busy', { pid: 300 })]);
  const page = await openPage();
  await page.until((x) => x.rows.includes(A) && x.rows.includes(B), 'the rows');
  await page.eval('window.__notes = []; window.Notification = function (t) { window.__notes.push(t); }; window.Notification.permission = "granted"; true');
  fake.snapshot = snapshotOf([row(A, 'Spike', 'waiting', { muted: true }), row(B, 'Other', 'idle', { pid: 200 }), row(C, 'Third', 'idle', { pid: 300, unseen: true, unseenAt: 5000, muted: true })]);
  let s = await page.until((x) => x.mutedRows.length === 2, 'the muted rows');
  await sleep(600);                                          // two more polls
  s = await page.sample();
  assert.deepEqual(s.notes, [], 'muted: silent');
  fake.snapshot = snapshotOf([row(A, 'Spike', 'waiting'), row(B, 'Other', 'idle', { pid: 200 }), row(C, 'Third', 'idle', { pid: 300, unseen: true, unseenAt: 5000 })]);
  s = await page.until((x) => x.mutedRows.length === 0, 'unmuted');
  await sleep(600);
  s = await page.sample();
  assert.deepEqual(s.notes, [], 'unmuted while waiting or unseen: still silent');
  fake.snapshot = snapshotOf([row(A, 'Spike', 'waiting'), row(B, 'Other', 'waiting', { pid: 200 }), row(C, 'Third', 'idle', { pid: 300, unseen: true, unseenAt: 6000 })]);
  s = await page.until((x) => x.notes && x.notes.length === 2, 'one Notification each');
  assert.deepEqual(s.notes.slice().sort(), ['Other needs you', 'Third is done']);
  await sleep(600);
  s = await page.sample();
  assert.equal(s.notes.length, 2, 'once each');
  await page.close();
});

test('page: a typed filter keeps the muted mark and unfolds a folded section for the match', opts, async () => {
  fake.calls.length = 0;
  fake.snapshot = snapshotOf([row(A, 'Spike muted', 'idle', { muted: true }), row(B, 'Other', 'idle', { pid: 200 })]);
  const page = await openPage();
  let s = await page.until((x) => x.rows.includes(A) && x.rows.includes(B), 'both rows in the section');
  await page.click('#sections > .section[data-section="w1"] > .section-head .fold');
  s = await page.until((x) => x.sections[0].folded, 'the section folded');
  assert.equal(s.sections[0].expanded, 'false');
  await page.type('muted');
  s = await page.until((x) => x.rows.length === 1 && !x.sections[0].folded, 'the match in its section');
  assert.deepEqual([s.sections[0].expanded, s.muteMarks, s.rows], ['true', 1, [A]]);
  await page.type('');
  s = await page.until((x) => x.sections[0] && x.sections[0].folded, 'folded again');
  assert.deepEqual(s.sections[0].rows.length, 2, 'the fold state survived the filter');
  await page.close();
});

test('page: every running row stays in its section however long it has been idle; only archived rows are put away; a header folds its section', opts, async () => {
  fake.calls.length = 0;
  fake.snapshot = snapshotOf([
    row(A, 'Fresh', 'idle', win(1, 'alpha')),
    row(B, 'Idle three days', 'idle', Object.assign({ pid: 200, activityAt: ago(3 * 24 * 60) }, win(1, 'alpha'))),
    row(C, 'Older', 'idle', Object.assign({ pid: 300, activityAt: ago(400) }, win(2, 'beta'))),
    row(D, 'Archived', 'idle', Object.assign({ pid: 400, activityAt: ago(600), archived: true, archivedBy: 'claude-code' }, win(1, 'alpha'))),
  ]);
  const page = await openPage();
  let s = await page.until((x) => x.sections.length === 2, 'two sections');
  assert.deepEqual(s.sections.map((sec) => [sec.rows, sec.stale]), [[[A, B], null], [[C], null]], 'idle rows shown, no fold button');
  assert.equal(s.toggleArchived, 'Show 1 archived', 'the archived row is the only one put away');
  assert.equal(await page.eval('document.body.textContent.indexOf("idle over 2h") === -1'), true);
  await page.click('#sections > .section[data-section="w1"] > .section-head .fold');
  s = await page.until((x) => x.sections[0].folded, 'folded');
  assert.deepEqual([s.sections[0].expanded, s.sections[1].folded], ['false', false]);
  await page.close();
});

test('page: a typed filter says so above the sections with "n of N" and a clear button; clear and Esc bring every row back; zero matches keep the line', opts, async () => {
  fake.calls.length = 0;
  fake.snapshot = snapshotOf([row(A, 'Spike', 'idle', { name: 'cuvis-ai-6c' }), row(B, 'Other', 'idle', { pid: 200, name: 'gymetiq-88' }), row(C, 'Put away', 'idle', { pid: 300, archived: true, archivedBy: 'board' })]);
  const page = await openPage();
  let s = await page.until((x) => x.rows.length === 2, 'two rows');
  assert.equal(s.filterline, null, 'no line without a query');
  await page.type('cuvis-ai-6c');
  s = await page.until((x) => x.rows.length === 1, 'filtered');
  assert.deepEqual([s.rows, s.filterline], [[A], 'Filter “cuvis-ai-6c”: 1 of 3 sessionsclear']);
  await page.click('#filterline button[data-act="clearfilter"]');
  s = await page.until((x) => x.rows.length === 2 && x.filterline === null, 'cleared by the button');
  assert.equal(await page.eval('document.getElementById("q").value'), '');
  await page.type('nothing <b>"here"</b>');
  s = await page.until((x) => x.filterline !== null && x.rows.length === 0, 'no match');
  assert.equal(s.filterline, 'Filter “nothing <b>"here"</b>”: 0 of 3 sessionsclear', 'the query shows as text');
  assert.equal(await page.eval('document.querySelectorAll("#filterline b").length'), 0);
  await page.eval('document.getElementById("q").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); true');
  s = await page.until((x) => x.rows.length === 2 && x.filterline === null, 'cleared by Esc');
  await page.close();
});

test('page: the agent name other sessions use shows in the details and the row tooltip; left out of the details when it is the title or missing; HTML in it stays text', opts, async () => {
  fake.calls.length = 0;
  fake.snapshot = snapshotOf([
    row(A, 'Lentils simple routes', 'idle', { name: 'cuvis-ai-6c' }),
    row(B, 'V2 WUR Presentation', 'idle', { pid: 200, name: 'V2 WUR Presentation' }),
    row(C, 'No name', 'idle', { pid: 300, name: null }),
    row(D, 'Odd', 'idle', { pid: 400, name: '<i>x</i>' }),
  ]);
  const page = await openPage();
  let s = await page.until((x) => x.rows.length === 4, 'the rows');
  for (const id of [A, B, C, D]) await page.act(id, 'details');
  s = await page.until((x) => x.details.length === 4, 'the details of all four');
  assert.deepEqual(s.agents.sort(), [A + '=cuvis-ai-6c', D + '=<i>x</i>'].sort());
  assert.equal(await page.eval('document.querySelectorAll(".row .details i").length'), 0, 'rendered as text');
  assert.ok(s.details.find((d) => d.startsWith(A)).includes('agentcuvis-ai-6c'), JSON.stringify(s.details));
  assert.ok((await page.eval('document.querySelector(' + JSON.stringify(rowSel(A)) + ').title')).split(NL).includes('cuvis-ai-6c'), 'the row tooltip names it too');
  await page.eval('window.__copied = null; true');
  await page.click(rowSel(A) + ' .details [data-key="agent name"]');
  s = await page.until((x) => x.copied === 'cuvis-ai-6c', 'the name in the details copies');
  await page.close();
});

// -- order, locks and moves -----------------------------------------------------------------

const locksCalls = () => fake.calls.filter((c) => c.path === '/api/locks').map((c) => c.body);
const F = '99999999-7777-4777-8777-777777777777';
const G = '78787878-9999-4999-8999-999999999999';
const N = '34343434-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const Q = '12121212-8888-4888-8888-888888888888';
const secOf = (s, key) => s.sections.find((sec) => sec.key === key);
// Claude Code's order of these four: D works, then C (5 min), A (10 min), B (20 min)
const boardRows = (extra) => [
  row(A, 'Alpha idle', 'idle', Object.assign({ activityAt: ago(10) }, (extra || {})[A])),
  row(B, 'Beta waits vis', 'waiting', Object.assign({ pid: 200, activityAt: ago(20) }, (extra || {})[B])),
  row(C, 'Gamma idle vis', 'idle', Object.assign({ pid: 300, activityAt: ago(5) }, (extra || {})[C])),
  row(D, 'Delta works', 'busy', Object.assign({ pid: 400, activityAt: ago(30), workingSince: ago(2) }, (extra || {})[D])),
];
const otherWindow = () => row(Q, 'Elsewhere idle', 'idle', Object.assign({ pid: 800, activityAt: ago(2) }, win(2, 'beta')));
const auto = { order: { show: 'auto' } };

test('page: a section is one list in Claude Code\'s order: working sessions on top by their start, then running and ended rows together by their last message; every placed row has a grip', opts, async () => {
  fake.calls.length = 0;
  const rows = boardRows().concat([
    row(E, 'Eps works longer', 'busy', { pid: 500, activityAt: ago(50), workingSince: ago(1) }),
    row(N, 'Put away', 'idle', { pid: 600, archived: true, archivedBy: 'board' }),
  ]);
  fake.snapshot = snapshotOf(rows, Object.assign({ ended: [ended(F, 'Ended 7 min', { activityAt: ago(7) }), ended(G, 'Ended an hour', { activityAt: ago(60) })] }, auto));
  fake.search = { rows: [{ sessionId: Q, title: 'A past hit', live: false, cwd: 'C:\\code\\y', activityAt: ago(500), path: 'C:\\p\\y\\' + Q + '.jsonl', snippets: [] }] };
  const page = await openPage();
  let s = await page.until((x) => x.sections.length === 1 && x.sections[0].rows.length === 7, 'the rows');
  assert.deepEqual(s.sections[0].rows, [E, D, C, F, A, B, G], 'the two working rows by their start, then every other by its last message, ended ones among them');
  assert.deepEqual([s.handles, s.placed, s.lockMarks, s.locked, s.sortSwitch], [7, 7, 0, [], false], 'a grip on every placed row, none locked, no order switch');
  assert.deepEqual(s.ages, [E + '=1m', D + '=2m', C + '=5m', F + '=7m', A + '=10m', B + '=20m', G + '=1h'], 'a working card shows since when it works, every other the time since its last message');
  await page.click('#toggleArchived');
  s = await page.until((x) => x.archivedList.length === 1, 'the bottom group');
  assert.equal(s.handles, 7, 'no grip on a put away row');
  await page.search('past');
  await page.until((x) => x.results.length === 1, 'a search hit');
  assert.equal(await page.eval('document.querySelectorAll("#l-results .handle, #l-archived .handle").length'), 0, 'no grip on a search row');
  await page.search('');
  await page.until((x) => x.sections.length === 1 && x.sections[0].rows.length === 7, 'the board again');
  await page.click('#showMode button[data-show="running"]');
  s = await page.until((x) => x.endedRows.length === 0, 'running');
  assert.deepEqual(s.sections[0].rows, [E, D, C, A, B]);
  fake.search = { rows: [] };
  await page.close();
});

test('page: Lock in place holds a row at its place number in the list the switch shows, while sessions start, end and get written in; Unlock sends it back', opts, async () => {
  fake.calls.length = 0;
  const endedF = () => [ended(F, 'Ended 3 min', { activityAt: ago(3) })];
  fake.snapshot = snapshotOf(boardRows(), Object.assign({ ended: endedF() }, auto));
  const page = await openPage();
  let s = await page.until((x) => x.sections.length === 1 && x.sections[0].rows.length === 5, 'the rows');
  assert.deepEqual(s.sections[0].rows, [D, F, C, A, B]);
  await page.act(A, 'lock');
  s = await page.until((x) => x.locked.length === 1, 'locked at once');
  assert.deepEqual([s.locked, s.lockMarks, s.sections[0].rows], [[A], 1, [D, F, C, A, B]], 'the row stays where it was, with the lock mark');
  await page.until(() => locksCalls().length === 1, 'the POST');
  assert.deepEqual(locksCalls(), [{ set: { [A]: 3 }, move: {}, clear: [], within: null }], 'locked at its index in the list');
  const lockedA = { [A]: { lockSlot: 3 } };
  fake.snapshot = snapshotOf(boardRows(lockedA).concat([row(N, 'New one works', 'busy', { pid: 600, workingSince: ago(0) })]), Object.assign({ ended: endedF() }, auto));
  s = await page.until((x) => x.sections[0].rows.length === 6, 'a session started');
  assert.deepEqual(s.sections[0].rows, [N, D, F, A, C, B], 'the new card is on top, the locked one is still fourth, the others moved around it');
  fake.snapshot = snapshotOf(boardRows({ [A]: { lockSlot: 3, activityAt: ago(0) } }), Object.assign({ ended: endedF() }, auto));
  s = await page.until((x) => x.sections[0].rows.length === 5, 'the new session is gone again');
  assert.deepEqual(s.sections[0].rows, [D, F, C, A, B], 'writing in the locked session does not move it');
  await page.click('#showMode button[data-show="running"]');
  s = await page.until((x) => x.endedRows.length === 0, 'running');
  assert.deepEqual(s.sections[0].rows, [D, C, B, A], 'in running the hidden ended row takes no place: the card is fourth among the rows shown');
  fake.snapshot = snapshotOf(boardRows(lockedA).concat([row(N, 'New one works', 'busy', { pid: 600, workingSince: ago(0) })]), Object.assign({ ended: endedF() }, { order: { show: 'running' } }));
  s = await page.until((x) => x.sections[0].rows.length === 5, 'a session started in running');
  assert.deepEqual(s.sections[0].rows, [N, D, C, A, B], 'still fourth on screen');
  await page.act(A, 'lock');
  s = await page.until((x) => x.locked.length === 0, 'unlocked at once');
  await page.until(() => locksCalls().length === 2, 'the second POST');
  assert.deepEqual(locksCalls()[1], { set: {}, move: {}, clear: [A], within: null });
  fake.snapshot = snapshotOf(boardRows(), Object.assign({ ended: endedF() }, { order: { show: 'running' } }));
  s = await page.until((x) => x.sections[0].rows.length === 4 && x.sections[0].rows[2] === A, 'back in the order by time');
  assert.deepEqual(s.sections[0].rows, [D, C, A, B]);
  await page.close();
});

test('page: Alt+Down moves a card past its neighbour, locks it there and keeps the focus; a locked card it passes gets the place it now has; Alt+Up at the top is a no-op', opts, async () => {
  fake.calls.length = 0;
  // every row has a transcript, so each menu offers Steps: the keys on a focused row work as before
  const rows = () => boardRows({ [B]: { lockSlot: 3 } }).map((r) => Object.assign(r, { transcriptPath: 'C:\\x\\' + r.sessionId + '.jsonl' }));
  fake.snapshot = snapshotOf(rows(), auto);
  const page = await openPage();
  let s = await page.until((x) => x.sections.length === 1 && x.sections[0].rows.length === 4, 'the rows');
  for (const id of [A, B, C, D]) assert.equal((await page.menu(id))[0], 'steps', 'every menu starts with Steps');
  assert.deepEqual([s.sections[0].rows, s.locked], [[D, C, A, B], [B]]);
  await page.key(C, 'ArrowDown');
  s = await page.until((x) => x.sections[0].rows[1] === A, 'moved at once');
  assert.deepEqual([s.sections[0].rows, s.focused, s.locked.slice().sort()], [[D, A, C, B], C, [B, C].sort()], 'the card moved one place, is locked there and kept the focus');
  await page.until(() => locksCalls().length === 1, 'the POST');
  assert.deepEqual(locksCalls()[0], { set: { [C]: 2 }, move: {}, clear: [], within: null }, 'the locked card below did not change its place: nothing to move');
  await page.key(C, 'ArrowDown');
  s = await page.until((x) => x.sections[0].rows[3] === C, 'past the locked card');
  assert.deepEqual(s.sections[0].rows, [D, A, B, C]);
  await page.until(() => locksCalls().length === 2, 'the second POST');
  assert.deepEqual(locksCalls()[1], { set: { [C]: 3 }, move: { [B]: 2 }, clear: [], within: null }, 'the card it passed is rewritten to the place it now has');
  await page.key(D, 'ArrowUp');
  await sleep(300);
  s = await page.sample();
  assert.deepEqual([s.sections[0].rows, locksCalls().length], [[D, A, B, C], 2], 'the top card and Alt+Up: nothing happens');
  fake.snapshot = snapshotOf(boardRows({ [B]: { lockSlot: 2 }, [C]: { lockSlot: 3 } }), auto);
  await sleep(600);
  s = await page.sample();
  assert.deepEqual(s.sections[0].rows, [D, A, B, C], 'the snapshot agrees');
  await page.close();
});

test('page: a drag by the grip drops a card next to another and locks it; an ended card moves like a running one; a drop on another section is refused', opts, async () => {
  fake.calls.length = 0;
  fake.snapshot = snapshotOf(boardRows().concat([otherWindow()]), Object.assign({ ended: [ended(F, 'Ended 7 min', { activityAt: ago(7) })] }, auto));
  const page = await openPage();
  let s = await page.until((x) => x.sections.length === 2 && x.handles === 6, 'two sections with rails');
  assert.deepEqual(secOf(s, 'w1').rows, [D, C, F, A, B]);
  let r = await page.drag(B, D, true);
  assert.deepEqual([r.allowed, r.marks], [true, 1], 'the drop was allowed and the target marked');
  s = await page.until((x) => secOf(x, 'w1').rows[0] === B, 'moved at once');
  assert.deepEqual([secOf(s, 'w1').rows, s.dropMarks, s.locked], [[B, D, C, F, A], 0, [B]]);
  await page.until(() => locksCalls().length === 1, 'the POST');
  assert.deepEqual(locksCalls()[0], { set: { [B]: 0 }, move: {}, clear: [], within: null });
  r = await page.drag(F, A, false);
  assert.equal(r.allowed, true, 'an ended card is dragged like any other');
  s = await page.until((x) => secOf(x, 'w1').rows[4] === F, 'the ended card moved');
  assert.deepEqual([secOf(s, 'w1').rows, s.locked.slice().sort()], [[B, D, C, A, F], [B, F].sort()]);
  await page.until(() => locksCalls().length === 2, 'the second POST');
  assert.deepEqual(locksCalls()[1], { set: { [F]: 4 }, move: {}, clear: [], within: null });
  r = await page.drag(C, Q, false);
  assert.deepEqual([r.allowed, r.marks], [false, 0], 'a card onto another window section: refused');
  await sleep(300);
  s = await page.sample();
  assert.deepEqual([secOf(s, 'w1').rows, secOf(s, 'w2').rows, locksCalls().length], [[B, D, C, A, F], [Q], 2]);
  await page.close();
});

test('page: a failed /api/locks drops the pending lock, the card is free again and the notice says why; an older failure does not undo a newer change', opts, async () => {
  fake.calls.length = 0;
  fake.snapshot = snapshotOf(boardRows(), auto);
  fake.locks = () => ({ status: 500, body: { ok: false, error: 'EACCES: permission denied' } });
  const page = await openPage();
  await page.until((x) => x.sections.length === 1 && x.sections[0].rows.length === 4, 'the rows');
  await page.key(C, 'ArrowDown');
  let s = await page.until((x) => x.notice !== null, 'the notice');
  assert.equal(s.notice, 'lock failed: EACCES: permission denied');
  assert.deepEqual([s.sections[0].rows, s.locked], [[D, C, A, B], []], 'the card returned and is not locked');
  // the first request fails late, the second succeeds at once: the late failure must leave the second lock alone
  fake.locks = (body) => (body.set && body.set[A] !== undefined ? { status: 500, body: { ok: false, error: 'late failure' }, delayMs: 700 } : locksOk());
  await page.act(A, 'lock');
  await page.act(B, 'lock');
  s = await page.until((x) => x.notice === 'lock failed: late failure', 'the late failure');
  assert.deepEqual(s.locked, [B], 'only the failed lock went');
  fake.locks = locksOk;
  await page.close();
});

test('page: a stale snapshot that lands before the /api/locks reply does not snap the card back', opts, async () => {
  fake.calls.length = 0;
  fake.snapshot = snapshotOf(boardRows(), auto);
  fake.locks = () => Object.assign(locksOk(), { delayMs: 900 });
  const page = await openPage();
  await page.until((x) => x.sections.length === 1 && x.sections[0].rows.length === 4, 'the rows');
  await page.key(C, 'ArrowDown');
  let s = await page.until((x) => x.sections[0].rows[1] === A, 'moved at once');
  await sleep(700);                                          // two or three polls without the lock, the reply still pending
  s = await page.sample();
  assert.deepEqual(s.sections[0].rows, [D, A, C, B], 'the pending lock holds under the stale polls');
  await page.until(() => locksCalls().length === 1, 'the POST');
  await sleep(400);
  s = await page.sample();
  assert.deepEqual(s.sections[0].rows, [D, A, C, B], 'and after the reply');
  fake.locks = locksOk;
  await page.close();
});

test('page: two moves in two sections inside the guard both hold', opts, async () => {
  fake.calls.length = 0;
  fake.snapshot = snapshotOf([
    row(A, 'A first', 'idle', { activityAt: ago(2) }), row(B, 'B second', 'idle', { pid: 200, activityAt: ago(3) }),
    row(C, 'C first', 'idle', Object.assign({ pid: 300, activityAt: ago(2) }, win(2, 'beta'))), row(D, 'D second', 'idle', Object.assign({ pid: 400, activityAt: ago(3) }, win(2, 'beta'))),
  ], auto);
  const page = await openPage();
  let s = await page.until((x) => x.sections.length === 2, 'two sections');
  await page.key(B, 'ArrowUp');
  s = await page.until((x) => secOf(x, 'w1').rows[0] === B, 'the first move');
  await page.key(D, 'ArrowUp');
  s = await page.until((x) => secOf(x, 'w2').rows[0] === D, 'the second move');
  await sleep(600);                                          // polls without the locks keep coming
  s = await page.sample();
  assert.deepEqual([secOf(s, 'w1').rows, secOf(s, 'w2').rows], [[B, A], [D, C]], 'both sections hold their new order');
  await page.until(() => locksCalls().length === 2, 'both POSTs');
  assert.deepEqual(locksCalls(), [{ set: { [B]: 0 }, move: {}, clear: [], within: null }, { set: { [D]: 0 }, move: {}, clear: [], within: null }]);
  await page.close();
});

test('page: with a filter typed the grip stays and Alt+Down goes past the next card the filter shows; locks past the end of a short list sit at its end in their order', opts, async () => {
  fake.calls.length = 0;
  fake.snapshot = snapshotOf(boardRows(), auto);
  const page = await openPage();
  await page.until((x) => x.sections.length === 1 && x.sections[0].rows.length === 4, 'the rows');
  await page.type('vis');
  let s = await page.until((x) => x.sections[0].rows.length === 2, 'the filter');
  assert.deepEqual([s.sections[0].rows, s.handles], [[C, B], 2], 'the filter hides two cards; the grip stays on the others');
  await page.key(C, 'ArrowDown');
  await page.until(() => locksCalls().length === 1, 'the POST');
  assert.deepEqual(locksCalls()[0], { set: { [C]: 3 }, move: {}, clear: [], within: null }, 'past B, the next card shown, and past the hidden card between them: the last place of the whole list');
  await page.type('');
  s = await page.until((x) => x.sections[0].rows.length === 4, 'the filter cleared');
  assert.deepEqual(s.sections[0].rows, [D, A, B, C]);
  fake.snapshot = snapshotOf(boardRows({ [A]: { lockSlot: 9 }, [B]: { lockSlot: 7 } }), auto);
  s = await page.until((x) => x.locked.length === 2 && x.sections[0].rows[3] === A, 'two locks past the end');
  assert.deepEqual(s.sections[0].rows, [D, C, B, A], 'both at the end, the lower slot first; the free cards fill the places before them');
  await page.close();
});

test('page: a move leaves the slot of a locked card it did not move, also one past the end of this list; when the cards would not come out as dropped, every lock is written at its place', opts, async () => {
  fake.calls.length = 0;
  // A was locked tenth in a longer list (auto with many ended rows); this list has four cards, so it shows last
  fake.snapshot = snapshotOf(boardRows({ [A]: { lockSlot: 9 } }), auto);
  const page = await openPage();
  let s = await page.until((x) => x.sections.length === 1 && x.locked.length === 1, 'the rows');
  assert.deepEqual(s.sections[0].rows, [D, C, B, A], 'the lock past the end sits at the end');
  await page.key(C, 'ArrowDown');
  s = await page.until((x) => x.sections[0].rows[1] === B, 'moved at once');
  assert.deepEqual(s.sections[0].rows, [D, B, C, A]);
  await page.until(() => locksCalls().length === 1, 'the POST');
  assert.deepEqual(locksCalls()[0], { set: { [C]: 2 }, move: {}, clear: [], within: null }, 'A did not move: its slot stays 9, its place in the longer list');
  await page.close();

  // three locks past the end; C goes before B. Kept at 9, A would sort after both: the cards would not come out as dropped
  fake.calls.length = 0;
  fake.snapshot = snapshotOf(boardRows({ [A]: { lockSlot: 9 }, [B]: { lockSlot: 12 }, [C]: { lockSlot: 15 } }), auto);
  const page2 = await openPage();
  s = await page2.until((x) => x.sections.length === 1 && x.locked.length === 3, 'three locks');
  assert.deepEqual(s.sections[0].rows, [D, A, B, C]);
  await page2.key(C, 'ArrowUp');
  s = await page2.until((x) => x.sections[0].rows[2] === C, 'moved at once');
  assert.deepEqual(s.sections[0].rows, [D, A, C, B], 'as dropped');
  await page2.until(() => locksCalls().length === 1, 'the POST');
  assert.deepEqual(locksCalls()[0], { set: { [C]: 2 }, move: { [A]: 1, [B]: 3 }, clear: [], within: null }, 'here every lock is written at the place it has');
  await page2.close();
});

test('page (browser): lock requests leave the page one after the other, so the server never takes a later change first', opts, async () => {
  fake.calls.length = 0;
  fake.snapshot = snapshotOf(boardRows(), auto);
  fake.locks = () => Object.assign(locksOk(), { delayMs: 700 });
  const page = await openPage();
  await page.until((x) => x.sections.length === 1 && x.sections[0].rows.length === 4, 'the rows');
  await page.act(A, 'lock');
  await page.act(A, 'lock');
  let s = await page.until((x) => x.locked.length === 0, 'both shown at once: locked, then unlocked');
  await page.until(() => locksCalls().length === 1, 'the first POST');
  await sleep(300);                                          // the first reply is still out
  assert.equal(locksCalls().length, 1, 'the unlock waits for the reply to the lock');
  await page.until(() => locksCalls().length === 2, 'then the second POST');
  assert.deepEqual(locksCalls(), [{ set: { [A]: 2 }, move: {}, clear: [], within: null }, { set: {}, move: {}, clear: [A], within: null }], 'in the order of the clicks');
  s = await page.sample();
  assert.deepEqual(s.locked, [], 'and the page shows the last click throughout');
  fake.locks = locksOk;
  await page.close();
});

test('page (browser): a lock request that gets no answer fails after its time, what waited behind it is not sent, and the next change goes out', opts, async () => {
  fake.calls.length = 0;
  fake.snapshot = snapshotOf(boardRows(), auto);
  // the server takes the first request and never answers it; from the second on it answers again
  let taken = 0;
  fake.locks = () => { taken += 1; return taken === 1 ? { never: true } : locksOk(); };
  // 3 s for an answer: the second click has to land within them also on a slow run. The hold is longer, so it is not what ends the first change.
  const page = await openPage('?hold=9000&reply=3000');
  await page.until((x) => x.sections.length === 1 && x.sections[0].rows.length === 4, 'the rows');
  await page.act(A, 'lock');                 // sent, and never answered
  await page.act(B, 'lock');                 // waits behind it
  let s = await page.until((x) => x.locked.length === 2, 'both changes shown at once');
  await page.until(() => locksCalls().length >= 1, 'the first POST');
  assert.deepEqual(locksCalls(), [{ set: { [A]: 2 }, move: {}, clear: [], within: null }], 'the first is out, the second waits');
  s = await page.until((x) => x.locked.length === 0, 'the request to run out of its time');
  assert.match(String(s.notice), /^lock failed: /, 'and the notice says so');
  await sleep(400);
  assert.equal(locksCalls().length, 1, 'the change that waited is not sent on top of a request nobody knows the fate of');
  assert.deepEqual((await page.sample()).locked, [], 'and it is not shown as done any more');
  await page.act(C, 'lock');                 // the page works on
  await page.until(() => locksCalls().length === 2, 'the next change to go out');
  assert.deepEqual(locksCalls()[1], { set: { [C]: 1 }, move: {}, clear: [], within: null });
  // answered, not only drawn: the reply marks the pending change (a failure would remove it), and a marked change ends when a snapshot agrees
  const pendingC = 'state.pendingLocks[' + JSON.stringify(C) + ']';
  let acked = false;
  for (let i = 0; i < 25 && !acked; i++) { await sleep(100); acked = await page.eval('Boolean(' + pendingC + ' && ' + pendingC + '.acked)'); }
  assert.equal(acked, true, 'the reply to the next change was taken as a success');
  fake.snapshot = snapshotOf(boardRows({ [C]: { lockSlot: 1 } }), auto);   // the server's list now holds the lock
  let pending = -1;
  for (let i = 0; i < 25 && pending !== 0; i++) { await sleep(100); pending = await page.eval('Object.keys(state.pendingLocks).length'); }
  assert.equal(pending, 0, 'and the change ends when a snapshot agrees');
  assert.deepEqual((await page.sample()).locked, [C], 'the card is locked as the server says');
  await page.act(D, 'lock');                 // and the queue is free behind it
  await page.until(() => locksCalls().length === 3, 'a further change to go out');
  fake.locks = locksOk;
  fake.snapshot = snapshotOf(boardRows(), auto);
  await page.close();
});

test('page (browser): a lock change that waits behind a slow reply is held until it is sent and then for the full hold, not from the click', opts, async () => {
  fake.calls.length = 0;
  const unlocked = () => snapshotOf(boardRows(), auto);
  const locked = () => snapshotOf(boardRows({ [A]: { lockSlot: 2 } }), auto);
  fake.snapshot = unlocked();
  // a slow server. The lock is written after 1 s and answered after 2 s, longer than the hold of 1.5 s; the unlock is written just before its answer, after 1.2 s.
  fake.locks = (body) => {
    const isClear = Boolean(body.clear && body.clear.length);
    const delayMs = isClear ? 1200 : 2000;
    setTimeout(() => { fake.snapshot = isClear ? unlocked() : locked(); }, isClear ? delayMs - 60 : 1000);
    return Object.assign(locksOk(), { delayMs });
  };
  const page = await openPage('?hold=1500');
  await page.until((x) => x.sections.length === 1 && x.sections[0].rows.length === 4, 'the rows');
  await page.act(A, 'lock');
  await page.act(A, 'lock');
  const clicked = Date.now();
  await page.until((x) => x.locked.length === 0, 'locked, then unlocked, both shown at once');
  await sleep(Math.max(0, clicked + 1750 - Date.now()));     // a hold counted from the click would be over, the snapshots say "locked", the unlock still waits to be sent
  let s = await page.sample();
  assert.deepEqual(s.locked, [], 'the unlock holds while it waits to be sent');
  await page.until(() => locksCalls().length === 2, 'the unlock is sent once the lock was answered');   // about 2 s after the clicks
  await sleep(600);                                          // the snapshots still say "locked"; the answer to the unlock is still out
  s = await page.sample();
  assert.deepEqual(s.locked, [], 'and after it was sent: its hold counts from then');
  await sleep(1300);                                         // the unlock is written and answered
  s = await page.sample();
  assert.deepEqual([s.locked, s.sections[0].rows], [[], [D, C, A, B]], 'and the snapshot agrees');
  fake.locks = locksOk;
  fake.snapshot = unlocked();
  await page.close();
});

test('page: placeRows puts every row once whatever the order it gets them in: all rows locked, one slot twice, and the same list for the same rows shuffled', opts, async () => {
  fake.calls.length = 0;
  fake.snapshot = snapshotOf(boardRows(), auto);
  const page = await openPage();
  await page.until((x) => x.sections.length === 1, 'the page');
  const place = (rows) => page.eval('placeRows(' + JSON.stringify(rows) + ').map(function (s) { return s.sessionId; })');
  const r = (id, extra) => Object.assign({ sessionId: id, status: 'idle', activityAt: 1000, workingSince: null, lockSlot: null }, extra);
  assert.deepEqual(await place([r(C, { lockSlot: 1 }), r(A, { lockSlot: 1 }), r(B, { lockSlot: 0 })]), [B, A, C], 'all locked and one slot twice: by slot, then by id, no row lost');
  const mixed = [r(A, { activityAt: 3000 }), r(B, { lockSlot: 1 }), r(C, { status: 'busy', workingSince: 500 }), r(D, { activityAt: 2000 }), r(E, { lockSlot: 0 })];
  assert.deepEqual(await place(mixed), [E, B, C, A, D], 'the locks at their slots, then the working row, then by the last message');
  assert.deepEqual(await place(mixed.slice().reverse()), [E, B, C, A, D], 'the same list for the same rows in another order');
  assert.deepEqual(await place([]), []);
  await page.close();
});

test('page: the keyboard keeps its place across a render: Tab from a row reaches its id, then its ⋯ (Archive on the row stays out of the Tab order); a focused ⋯ keeps the focus through the polls, the menu it opens keeps the focus on its item while polls land, Enter locks and Shift+F10 opens it again to unlock; a focused row keeps the focus; of the copy buttons the same one gets it back', opts, async () => {
  fake.calls.length = 0;
  fake.snapshot = snapshotOf(boardRows({ [A]: { name: 'agent-a', transcriptPath: 'C:\\x\\a.jsonl' } }), auto);
  const page = await openPage();
  await page.until((x) => x.sections.length === 1 && x.sections[0].rows.length === 4, 'the rows');
  const focusedItem = () => page.eval('document.activeElement && document.activeElement.closest && document.activeElement.closest("#menu") ? document.activeElement.getAttribute("data-act") : null');
  await page.eval('document.querySelector(' + JSON.stringify(rowSel(A)) + ').focus(); true');
  await page.press('Tab');                                   // the id
  await page.press('Tab');                                   // the ⋯, shown while its row has the focus
  assert.equal(await page.eval('document.activeElement.getAttribute("data-act")'), 'menu');
  await sleep(700);                                          // two or three polls, each one a render
  let s = await page.sample();
  assert.deepEqual([s.focusedIn, s.focusedAct], [A, 'menu'], 'the new ⋯ of the same row holds the focus');
  await page.press('Enter');
  s = await page.until((x) => x.menuOpen === A, 'the menu, opened by the keyboard');
  assert.equal(await focusedItem(), 'steps', 'its first item has the focus');
  await sleep(700);                                          // polls land while the menu is open
  for (let k = 0; k < 4; k++) await page.press('ArrowDown');   // past details, copy id and rename to the lock
  await sleep(700);
  assert.equal(await focusedItem(), 'lock', 'the focus stayed on the item through the polls');
  await page.press('Enter');
  s = await page.until((x) => x.locked.length === 1 && x.menuOpen === null, 'locked from the menu');
  assert.deepEqual([s.focusedIn, s.focusedAct], [A, null], 'the focus is back on its row');
  await page.press('F10', 8);                                // Shift+F10 on the focused row
  await page.until((x) => x.menuOpen === A, 'the menu by Shift+F10');
  assert.equal(await page.eval('Array.prototype.map.call(document.querySelectorAll("#menu .mi"), function (b) { return b.textContent; })[4]'), 'Unlock');
  for (let k = 0; k < 4; k++) await page.press('ArrowDown');
  await page.press('Enter');
  s = await page.until((x) => x.locked.length === 0 && x.menuOpen === null, 'unlocked from the menu');
  await page.press('F10', 8);
  await page.until((x) => x.menuOpen === A, 'the menu once more');
  await page.press('Escape');
  s = await page.until((x) => x.menuOpen === null, 'Escape closes it');
  assert.deepEqual([s.focusedIn, s.focusedAct, s.locked], [A, null, []], 'the focus is back on the row and nothing ran');
  await page.eval('document.querySelector(' + JSON.stringify(rowSel(C)) + ').focus(); true');
  await sleep(700);                                          // two or three polls, each one a render
  s = await page.sample();
  assert.deepEqual([s.focusedIn, s.focusedAct], [C, null], 'a focused card keeps the focus through the polls');
  // the id on the row and the id, agent name and transcript path in its details are buttons with the action "copyval"
  await page.act(A, 'details');
  await page.until((x) => x.details.some((d) => d.indexOf(A + '=') === 0 && /transcript/.test(d)), 'the details');
  const pathButton = 'Array.prototype.slice.call(document.querySelectorAll(' + JSON.stringify(rowSel(A) + ' .details .copyval') + ')).pop()';
  assert.ok(await page.eval('document.querySelectorAll(' + JSON.stringify(rowSel(A) + ' [data-act="copyval"]') + ').length') >= 3, 'three or more copy buttons on the row');
  await page.eval('window.__copied = null; ' + pathButton + '.focus(); document.activeElement.click(); true');
  s = await page.until((x) => x.copied !== null, 'the first copy');
  assert.match(s.copied, /a\.jsonl$/, 'the transcript path');
  await page.eval('window.__copied = null; document.activeElement.click(); true');
  s = await page.until((x) => x.copied !== null, 'the second copy');
  assert.match(s.copied, /a\.jsonl$/, 'the second press copies the path again: the focus came back to the same button, not to the first of the three');
  await page.close();
});

test('page: the focus follows a copy button of the details when the agent name line before it goes and comes back: a press copies the same value both times', opts, async () => {
  fake.calls.length = 0;
  const path = 'C:\\x\\a.jsonl';
  fake.snapshot = snapshotOf(boardRows({ [A]: { name: 'agent-a', transcriptPath: path } }), auto);
  const page = await openPage();
  await page.until((x) => x.rows.includes(A), 'the rows');
  await page.act(A, 'details');
  await page.until((x) => x.agents.length === 1, 'the agent name in the details');
  await page.eval('window.__copied = null; document.querySelector(' + JSON.stringify(rowSel(A) + ' .details [data-key="transcript path"]') + ').focus(); true');
  fake.snapshot = snapshotOf(boardRows({ [A]: { transcriptPath: path } }), auto);   // the name is gone: the path button moves up a line
  await page.until((x) => x.agents.length === 0, 'the details without the agent name');
  await page.eval('document.activeElement.click(); true');
  let s = await page.until((x) => x.copied !== null, 'a copy after the agent name went');
  assert.equal(s.copied, path, 'the path: the focus stayed on its button, it did not fall back to the row');
  fake.snapshot = snapshotOf(boardRows({ [A]: { name: 'agent-a', transcriptPath: path } }), auto);   // the name is back above it
  await page.until((x) => x.agents.length === 1, 'the agent name is back');
  await page.eval('window.__copied = null; document.activeElement.click(); true');
  s = await page.until((x) => x.copied !== null, 'a copy after the agent name came back');
  assert.equal(s.copied, path, 'the path again, not the agent name that now stands before it');
  await page.close();
});

test('page: lock then unlock in a row: a snapshot that knows only the first write does not show the card locked again', opts, async () => {
  fake.calls.length = 0;
  fake.snapshot = snapshotOf(boardRows(), auto);
  fake.locks = () => Object.assign(locksOk(), { delayMs: 1500 });
  const page = await openPage();
  await page.until((x) => x.sections.length === 1 && x.sections[0].rows.length === 4, 'the rows');
  await page.act(A, 'lock');
  await page.until((x) => x.locked.length === 1, 'locked');
  await page.act(A, 'lock');
  await page.until((x) => x.locked.length === 0, 'unlocked');
  const polled = async (count) => { const from = fake.polls; while (fake.polls < from + count) await sleep(20); await sleep(80); };   // that many polls answered, and rendered
  await polled(2);                                           // polls from before both writes: they agree with "unlocked" by chance
  fake.snapshot = snapshotOf(boardRows({ [A]: { lockSlot: 2 } }), auto);   // the next polls know the first write only
  await polled(2);
  let s = await page.sample();
  assert.deepEqual(s.locked, [], 'the unlock holds: its own reply is still out');
  fake.snapshot = snapshotOf(boardRows(), auto);
  await page.until(() => locksCalls().length === 2, 'both POSTs');
  await sleep(1700);                                         // both replies are in
  await polled(2);
  s = await page.sample();
  assert.deepEqual(s.locked, [], 'and after the replies');
  fake.locks = locksOk;
  await page.close();
});

test('page (webview): the lock button posts a locks message with a seq; a failed locksResult for that seq frees the card and shows the notice; a good one holds until the snapshot agrees', opts, async () => {
  const page = await openWebviewPage(snapshotOf(boardRows(), auto));
  const locksPosted = (s) => s.posted.filter((m) => m.type === 'locks');
  await page.act(A, 'lock');
  let s = await page.until((x) => locksPosted(x).length === 1, 'the locks message');
  assert.deepEqual(locksPosted(s)[0], { type: 'locks', set: { [A]: 2 }, move: {}, clear: [], within: null, seq: 1 });
  assert.deepEqual(s.locked, [A], 'locked at once');
  await page.host({ type: 'locksResult', ok: false, seq: 1, message: 'EACCES: permission denied' });
  s = await page.until((x) => x.notice !== null, 'the notice');
  assert.deepEqual([s.notice, s.locked], ['lock failed: EACCES: permission denied', []], 'the reply reached the page over the message path');
  await page.act(A, 'lock');
  s = await page.until((x) => locksPosted(x).length === 2, 'the second message');
  assert.equal(locksPosted(s)[1].seq, 2);
  await page.host({ type: 'locksResult', ok: true, seq: 2, message: '' });
  await page.host({ type: 'snapshot', data: snapshotOf(boardRows(), auto) });   // a snapshot from before the write
  await sleep(200);
  s = await page.sample();
  assert.deepEqual(s.locked, [A], 'held under a snapshot that does not know the lock yet');
  await page.host({ type: 'snapshot', data: snapshotOf(boardRows({ [A]: { lockSlot: 2 } }), auto) });
  await sleep(200);
  s = await page.sample();
  assert.deepEqual([s.locked, s.sections[0].rows], [[A], [D, C, A, B]]);
  assert.equal(s.posted.some((m) => m.type === 'order' || m.type === 'sortMode'), false, 'the retired messages are never sent');
  await page.close();
});

test('page: rows still offer their actions, in the menu now, with Steps first for a session that has a transcript (regression)', opts, async () => {
  fake.snapshot = snapshotOf([
    row(A, 'With transcript', 'idle', { transcriptPath: 'C:\\x\\a.jsonl' }),
    row(B, 'No transcript', 'idle', { pid: 200, transcriptPath: null }),
  ]);
  const page = await openPage();
  const s = await page.until((x) => x.rows.includes(A) && x.rows.includes(B), 'both rows');
  assert.equal(s.rows.length, 2);
  assert.deepEqual(await page.menu(A), ['steps', 'details', 'copyval', 'retitle', 'lock', 'mute', 'archive', 'end'], 'the row with a transcript offers Steps ahead of the other items');
  assert.deepEqual(await page.menu(B), ['details', 'copyval', 'retitle', 'lock', 'mute', 'archive', 'end'], 'no transcript: no Steps, the rest unchanged');
  await page.openMenu(A);
  assert.equal(await page.eval('document.querySelector("#menu .mi[data-act=steps] .lbl").textContent'), 'Steps', 'the item says just Steps');
  await page.press('Escape');
  await page.act(A, 'steps');
  await page.close();
});

// -- one row per session, its light and its menu ---------------------------------------------

/** Wait until the fake API has answered `count` more polls and the page had a moment to draw them. */
async function polls(count) { const from = fake.polls || 0; while ((fake.polls || 0) < from + count) await sleep(20); await sleep(80); }

test('page: one 24 px line per row; the light shows the state by shape (diamond needs you, dot in a ring answered, dot working, small dot idle, ring kept, none ended), its label says it in words and the tooltip starts with the words and since when; the context number shows only past the save line', opts, async () => {
  fake.calls.length = 0;
  const snap = snapshotOf([], Object.assign({ order: { show: 'auto' } }));
  const at = snap.at;
  const H = '45454545-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  snap.sessions = [
    row(A, 'Waits', 'waiting', { statusUpdatedAt: at - 4 * 60000, activityAt: at - 4 * 60000 }),
    row(B, 'Works', 'busy', { pid: 200, workingSince: at - 100000, activityAt: at - 100000 }),
    row(C, 'Answered', 'idle', { pid: 300, unseen: true, unseenAt: at - 2 * 60000, activityAt: at - 2 * 60000 }),
    row(D, 'Rests', 'idle', { pid: 400, activityAt: at - 3 * 60000, contextTokens: 95000 }),
    row(E, 'Full', 'idle', { pid: 500, activityAt: at - 5 * 60000, contextTokens: 100000 }),
  ];
  snap.ended = [ended(F, 'Was open', { kept: true, activityAt: at - 6 * 60000 }), ended(H, 'Long done', { activityAt: at - 60 * 60000 })];
  fake.snapshot = snap;
  const page = await openPage();
  const s = await page.until((x) => x.rows.length === 7, 'the rows');
  const of = (list, id) => (list.find((x) => x.startsWith(id + '=')) || '').slice(id.length + 1);
  assert.deepEqual([A, B, C, D, F, H].map((id) => of(s.lights, id)), ['waiting', 'busy', 'unseen', 'idle', 'kept', 'ended']);
  assert.deepEqual([A, B, C, D, F, H].map((id) => of(s.statusWords, id)), ['needs you: permission prompt', 'working', 'answered, not opened', 'idle', 'kept', 'ended']);
  assert.deepEqual([A, B, C, D, F, H].map((id) => of(s.statusLines, id)), [
    'needs you: permission prompt · waiting 4m', 'working 1m 40s', 'answered 2m ago, not opened since', 'idle 3m',
    'kept: it was running when its window closed; a click resumes it', 'ended · last message 1h ago',
  ]);
  const geo = await page.eval('Array.prototype.map.call(document.querySelectorAll("#sections .row[data-session]"), function (r) {'
    + ' var line = r.querySelector(".line"); var st = document.getElementById(r.getAttribute("aria-describedby"));'
    + ' var light = getComputedStyle(r.querySelector(".light"), "::before");'
    + ' return { id: r.getAttribute("data-session"), h: Math.round(line.getBoundingClientRect().height), tip: r.title.split(String.fromCharCode(10))[0], described: st ? st.textContent : null, role: r.getAttribute("role"),'
    + ' shape: { w: light.width, radius: light.borderRadius, rotate: light.transform !== "none", border: light.borderTopWidth, display: light.display },'
    + ' ctx: (r.querySelector(".ctxn") || {}).textContent || null, ctxLevel: r.querySelector(".ctxn") ? r.querySelector(".ctxn").className : null }; })');
  const g = (id) => geo.find((x) => x.id === id);
  assert.ok(geo.every((x) => x.h === 24), 'one 24 px line each: ' + JSON.stringify(geo.map((x) => x.h)));
  assert.ok(geo.every((x) => x.tip === of(s.statusLines, x.id) && x.described === x.tip && x.role === 'listitem'), 'the tooltip and what a screen reader hears start with the status line');
  assert.deepEqual([g(A).shape.rotate, g(A).shape.radius], [true, '0px'], 'needs you: a square turned into a diamond');
  assert.deepEqual([parseFloat(g(C).shape.border) >= 1, g(C).shape.radius], [true, '50%'], 'answered: a dot inside a ring (the browser rounds the ring to whole device pixels)');
  assert.deepEqual([g(B).shape.w, g(D).shape.w], ['7px', '6px'], 'working a dot, idle a smaller one');
  assert.deepEqual([parseFloat(g(F).shape.border) >= 1, g(H).shape.display], [true, 'none'], 'kept a ring, ended no light');
  assert.deepEqual([g(D).ctx, g(D).ctxLevel, g(E).ctx, g(E).ctxLevel, g(B).ctx], ['95%', 'ctxn warn', '100%', 'ctxn crit', null], 'past the save line warn, at the compact line crit, else nothing');
  await page.close();
});

test('page: a hovered row shows how full its context is, left of its buttons, and the tooltip has the count, also on an ended row; nothing moves; past the save line the hovered number takes over from the standing one, which the buttons cover, in its colour', opts, async () => {
  fake.calls.length = 0;
  const snap = snapshotOf([
    row(A, 'A session with a title long enough to reach the buttons of its row', 'idle', { contextTokens: 34000 }),
    row(B, 'No count yet', 'idle', { pid: 200, contextTokens: null }),
    row(D, 'Nearly full', 'idle', { pid: 400, contextTokens: 95000 }),
  ], Object.assign({ ended: [ended(F, 'Ended', { contextTokens: 62000 })] }, auto));
  fake.snapshot = snap;
  const page = await openPage();
  await page.until((x) => x.rows.length === 4, 'the rows');
  const look = (id) => page.eval('(function () { var r = document.querySelector(' + JSON.stringify(rowSel(id)) + '); var h = r.querySelector(".hctx"), b = r.querySelector(".hov button"), t = r.querySelector(".title").getBoundingClientRect(); var box = h && h.getBoundingClientRect();'
    + ' return { text: h ? h.textContent : null, said: h ? h.getAttribute("aria-label") : null, shown: h ? getComputedStyle(h).display !== "none" && getComputedStyle(h).opacity === "1" : false, left: h && b ? Math.round(box.right) <= Math.round(b.getBoundingClientRect().left) : null, title: Math.round(t.width), strip: getComputedStyle(r.querySelector(".hov")).backgroundColor, colour: h ? getComputedStyle(h).color : null, standing: (function (c) { return c ? { shown: getComputedStyle(c).visibility === "visible" && getComputedStyle(c).display !== "none", colour: getComputedStyle(c).color } : null; })(r.querySelector(".ctxn")), tip: r.title.split(String.fromCharCode(10)) }; })()');
  await page.pointer('#counts', 'move');
  const still = await look(A);
  assert.deepEqual([still.shown, still.strip], [false, 'rgba(0, 0, 0, 0)'], 'not before the row is pointed at');
  await page.pointer(rowSel(A) + ' .title', 'move');
  const over = await look(A);
  assert.deepEqual([over.text, over.said, over.shown, over.left, over.title], ['34%', 'context 34.0k of 100k (34%)', true, true, still.title], 'on hover, left of the buttons, and the title keeps its width');
  assert.notEqual(over.strip, 'rgba(0, 0, 0, 0)', 'the title does not show through between the number and the buttons');
  assert.equal(over.tip[2], 'context 34.0k of 100k (34%)');
  assert.equal(over.tip[1], await page.eval('document.querySelector(' + JSON.stringify(rowSel(A) + ' .title') + ').textContent'), 'the title, which the strip covers in a narrow side bar');
  await page.pointer(rowSel(B) + ' .title', 'move');
  const none = await look(B);
  assert.deepEqual([none.text, none.tip.some((x) => x.startsWith('context'))], [null, false], 'no count, nothing said');
  const full = await look(D);
  assert.deepEqual([full.standing.shown, full.shown], [true, false], 'past the save line a number stands on the row');
  await page.pointer(rowSel(D) + ' .title', 'move');
  const taken = await look(D);
  assert.deepEqual([taken.standing.shown, taken.shown, taken.text, taken.colour, taken.tip[2]], [false, true, '95%', full.standing.colour, 'context 95.0k of 100k (95%)'], 'hovered: one number, beside the buttons, still amber');
  assert.notEqual(taken.colour, over.colour);
  await page.pointer(rowSel(F) + ' .title', 'move');
  const past = await look(F);
  assert.deepEqual([past.text, past.shown, past.tip[2]], ['62%', true, 'context 62.0k of 100k (62%)'], 'an ended one: how full it was');
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 300, height: 800, deviceScaleFactor: 1, mobile: false }, page.sessionId);
  await page.pointer(rowSel(D) + ' .title', 'move');
  assert.deepEqual([(await look(D)).text, (await look(D)).shown], ['95%', true], 'a narrow row drops the number of the save line, so the hover shows it');
  fake.snapshot = Object.assign({}, snap, { at: Date.now(), limits: { compact: null, save: null } });
  await polls(2);
  await page.pointer(rowSel(A) + ' .title', 'move');
  const bare = await look(A);
  assert.deepEqual([bare.text, bare.tip[2]], ['34.0k', 'context 34.0k'], 'no compact limit in the settings: the count alone');
  await page.close();
});

test('page: hovering a row shows ⋯ in place of the time and keeps the id; the width of the line does not change; leaving brings the time back', opts, async () => {
  fake.calls.length = 0;
  fake.snapshot = snapshotOf([row(A, 'Spike', 'idle'), row(B, 'Other', 'idle', { pid: 200 })]);
  const page = await openPage();
  await page.until((x) => x.rows.length === 2, 'the rows');
  const look = () => page.eval('(function () { var r = document.querySelector(' + JSON.stringify(rowSel(A)) + '); var age = r.querySelector(".tm .age"), more = r.querySelector(".tm .more"), sid = r.querySelector(".sid");'
    + ' return { age: getComputedStyle(age).visibility, more: getComputedStyle(more).opacity, sid: getComputedStyle(sid).visibility, sidRight: Math.round(sid.getBoundingClientRect().right), titleW: Math.round(r.querySelector(".title").getBoundingClientRect().width) }; })()');
  await page.pointer('#counts', 'move');
  const before = await look();
  assert.deepEqual([before.age, before.more, before.sid], ['visible', '0', 'visible'], 'the time shows, ⋯ does not');
  await page.pointer(rowSel(A) + ' .title', 'move');
  const over = await look();
  assert.deepEqual([over.age, over.more, over.sid], ['hidden', '1', 'visible'], 'under the pointer: ⋯ in place of the time, the id stays');
  assert.deepEqual([over.sidRight, over.titleW], [before.sidRight, before.titleW], 'nothing moves');
  await page.pointer('#counts', 'move');
  const after = await look();
  assert.deepEqual([after.age, after.more], ['visible', '0']);
  await page.close();
});

test('page: a right-click on a row opens its menu at the pointer; Escape closes it and gives the focus back to the row; a press outside closes it too', opts, async () => {
  fake.calls.length = 0;
  fake.snapshot = snapshotOf([row(A, 'Spike', 'idle'), row(B, 'Other', 'idle', { pid: 200 })]);
  const page = await openPage();
  await page.until((x) => x.rows.length === 2, 'the rows');
  const at = await page.pointer(rowSel(A) + ' .title', 'right');
  let s = await page.until((x) => x.menuOpen === A, 'the menu at the pointer');
  const pos = await page.eval('(function () { var r = document.getElementById("menu").getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width }; })()');
  assert.deepEqual([Math.round(pos.width), Math.abs(pos.top - at.y) < 2], [180, true], '180 px wide, its top at the pointer');
  assert.deepEqual(s.menuItems, ['details', 'copyval', 'retitle', 'lock', 'mute', 'archive', 'end'], 'what the row offers');
  await page.press('Escape');
  s = await page.until((x) => x.menuOpen === null, 'closed by Escape');
  assert.deepEqual([s.focusedIn, s.focusedAct], [A, null], 'the focus is back on the row');
  await page.pointer(rowSel(B) + ' .title', 'right');
  await page.until((x) => x.menuOpen === B, 'the menu of the other row');
  await page.pointer('#counts');
  s = await page.until((x) => x.menuOpen === null, 'closed by a press outside');
  assert.equal(fake.calls.filter((c) => /^\/api\/(focus|seen)\//.test(c.path)).length, 0, 'neither the right-click nor the press outside opened a session');
  await page.close();
});

test('page: End in the menu puts the focus on End?, which waits while it has the focus, across polls and past its 3 s; Enter ends; Escape, Tab and a press elsewhere keep the session', opts, async () => {
  fake.calls.length = 0;
  fake.snapshot = snapshotOf([row(A, 'Spike', 'idle'), row(B, 'Other', 'idle', { pid: 200 })]);
  fake.end = () => ({ status: 200, body: { ok: true, code: 'ended' } });
  const page = await openPage();
  await page.until((x) => x.rows.length === 2, 'the rows');
  await page.act(B, 'end');
  let s = await page.until((x) => x.confirmText === 'End?', 'the confirm');
  assert.deepEqual([s.focusedIn, s.focusedAct], [B, 'end'], 'the confirm has the focus');
  assert.equal(await page.eval('document.getElementById("live").textContent'), 'Press Enter to end it, Escape to keep it');
  await page.press('Escape');
  s = await page.until((x) => x.confirmText === null, 'Escape keeps it');
  assert.deepEqual([s.focusedIn, s.focusedAct, endCalls(B).length], [B, null, 0], 'the focus back on the row, nothing ended');
  await page.act(B, 'end');
  await page.until((x) => x.confirmText === 'End?', 'the confirm again');
  await page.press('Tab');
  s = await page.until((x) => x.confirmText === null, 'Tab keeps it');
  assert.equal(endCalls(B).length, 0);
  await page.act(B, 'end');
  await page.until((x) => x.confirmText === 'End?', 'and again');
  await page.pointer('#counts');
  s = await page.until((x) => x.confirmText === null, 'a press elsewhere keeps it');
  assert.equal(endCalls(B).length, 0);
  await page.act(A, 'end');
  await page.until((x) => x.confirmText === 'End?', 'the confirm on A');
  await sleep(3600);                                         // past its 3 s, and a dozen polls redrew the row
  s = await page.sample();
  assert.deepEqual([s.confirmText, s.focusedIn, s.focusedAct], ['End?', A, 'end'], 'held while it has the focus');
  await page.press('Enter');
  s = await page.until((x) => !x.rows.includes(A), 'ended');
  assert.deepEqual([endCalls(A).map((c) => c.query), endCalls(B).length], [[''], 0]);
  await page.close();
});

test('page: a menu item that no longer applies when it is chosen does nothing and the notice says why; a menu whose row leaves the page closes', opts, async () => {
  fake.calls.length = 0;
  fake.snapshot = snapshotOf([row(A, 'Spike', 'idle'), row(B, 'Other', 'idle', { pid: 200 })]);
  const page = await openPage();
  await page.until((x) => x.rows.length === 2, 'the rows');
  await page.openMenu(A);
  assert.ok((await page.sample()).menuItems.includes('archive'));
  fake.snapshot = snapshotOf([row(A, 'Spike', 'waiting', { archived: true, archivedBy: 'board' }), row(B, 'Other', 'idle', { pid: 200 })]);   // archived elsewhere meanwhile
  await polls(2);
  let s = await page.sample();
  assert.deepEqual([s.menuOpen, s.menuItems.includes('archive')], [A, true], 'the open menu is not redrawn by a poll');
  await page.pointer('#menu .mi[data-act="archive"]', 'click', false);
  s = await page.until((x) => x.notice !== null, 'the notice');
  assert.equal(s.notice, '“Archive” no longer applies to this session');
  assert.deepEqual([s.confirmText, s.menuOpen, endCalls(A).length], [null, null, 0], 'no confirm, nothing sent');
  await page.openMenu(B);
  fake.snapshot = snapshotOf([row(A, 'Spike', 'waiting', { archived: true, archivedBy: 'board' })]);   // B has gone
  s = await page.until((x) => !x.rows.includes(B) && x.menuOpen === null, 'the menu closes with its row');
  assert.equal(await page.eval('document.getElementById("menu").hidden'), true);
  await page.close();
});

test('page: a poll that lands between the press on ⋯ and its release does not eat the click', opts, async () => {
  fake.calls.length = 0;
  fake.snapshot = snapshotOf([row(A, 'Spike', 'idle'), row(B, 'Other', 'idle', { pid: 200 })]);
  const page = await openPage();
  await page.until((x) => x.rows.length === 2, 'the rows');
  const b = await page.pointer(rowSel(A) + ' [data-act="menu"]', 'move');
  const sid = await page.eval('JSON.stringify(document.elementFromPoint(' + b.x + ', ' + b.y + ').closest(".row").getAttribute("data-session"))');
  assert.equal(JSON.parse(sid), A);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: b.x, y: b.y, button: 'left', clickCount: 1 }, page.sessionId);
  await polls(2);                                            // two snapshots arrive while the button is down
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: b.x, y: b.y, button: 'left', clickCount: 1 }, page.sessionId);
  const s = await page.until((x) => x.menuOpen === A, 'the menu opened by that click');
  assert.equal(s.menuOpen, A);
  await page.close();
});

test('page: a hovered row shows Archive beside its id, over the end of the title, so nothing moves; a running row asks Archive? first (Enter archives), an ended row is archived at once; a row the board archived shows Unarchive in its place', opts, async () => {
  fake.calls.length = 0;
  fake.snapshot = snapshotOf([
    row(A, 'A running session with a title long enough to reach the buttons', 'idle', Object.assign({ activityAt: ago(1) }, win(1, 'alpha'))),
    row(B, 'Archived and waiting', 'waiting', Object.assign({ pid: 200, archived: true, archivedBy: 'board', activityAt: ago(2) }, win(1, 'alpha'))),
  ], Object.assign({ thisWindowId: 1, ended: [ended(F, 'Ended a while ago', Object.assign({ activityAt: ago(9) }, win(1, 'alpha')))] }, auto));
  const page = await openPage();
  await page.until((x) => x.rows.length === 3, 'the rows');
  const look = (id) => page.eval('(function () { var r = document.querySelector(' + JSON.stringify(rowSel(id)) + '); var a = r.querySelector(".arch"); var t = r.querySelector(".title").getBoundingClientRect(); var d = r.querySelector(".sid").getBoundingClientRect();'
    + ' return { arch: a ? Number(getComputedStyle(a).opacity) : null, act: a ? a.getAttribute("data-act") : null, title: Math.round(t.width), sid: Math.round(d.left), sidShown: d.width > 0, over: a ? Math.round(a.getBoundingClientRect().right) <= Math.round(d.left) : null }; })()');
  const still = await look(A);
  assert.deepEqual([still.arch, still.act], [0, 'archive'], 'drawn, not shown, until the row is hovered');
  assert.equal((await look(B)).act, 'unarchive', 'an archived row offers Unarchive, never Archive');
  await page.pointer(rowSel(A) + ' .title', 'move');
  const hovered = await look(A);
  assert.deepEqual([hovered.arch, hovered.sidShown, hovered.over, hovered.title, hovered.sid], [1, true, true, still.title, still.sid], 'shown on hover, left of the id; the title and the id keep their place');
  await page.pointer(rowSel(A) + ' .arch');
  let s = await page.until((x) => x.confirmText === 'Archive?', 'the confirm');
  assert.equal(s.focusedAct, 'archive', 'the confirm has the focus');
  assert.equal(fake.calls.filter((c) => c.path.startsWith('/api/end/')).length, 0, 'nothing sent before the confirm');
  await page.press('Enter');
  await page.until(() => fake.calls.some((c) => c.path === '/api/end/' + A), 'the end request');
  assert.equal(fake.calls.find((c) => c.path === '/api/end/' + A).query, '?archive=1');
  await page.pointer(rowSel(F) + ' .title', 'move');
  assert.deepEqual([(await look(F)).arch, (await look(F)).act], [1, 'archivepast']);
  await page.pointer(rowSel(F) + ' .arch');
  await page.until(() => fake.calls.some((c) => c.path === '/api/archive/' + F), 'the archive of the ended row, at once');
  await page.close();
});

test('page: a hovered running row shows Mute right beside Archive, over the end of the title; a press mutes it at once and the bell turns into Unmute, which waits until a snapshot agrees; nothing else is sent and the row does not open', opts, async () => {
  fake.calls.length = 0;
  fake.snapshot = snapshotOf([
    row(A, 'A running session with a title long enough to reach the buttons', 'idle', Object.assign({ activityAt: ago(1) }, win(1, 'alpha'))),
    row(B, 'Other', 'idle', Object.assign({ pid: 200, activityAt: ago(2) }, win(1, 'alpha'))),
  ], { thisWindowId: 1 });
  const page = await openPage();
  await page.until((x) => x.rows.length === 2, 'the rows');
  const look = (id) => page.eval('(function () { var r = document.querySelector(' + JSON.stringify(rowSel(id)) + '); var m = r.querySelector(".bell"); var a = r.querySelector(".arch"); var t = r.querySelector(".title").getBoundingClientRect(); var d = r.querySelector(".sid").getBoundingClientRect();'
    + ' if (!m) return { bell: null }; var mb = m.getBoundingClientRect(), ab = a.getBoundingClientRect();'
    + ' return { bell: Number(getComputedStyle(m).opacity), act: m.getAttribute("data-act"), label: m.getAttribute("aria-label"), busy: m.getAttribute("aria-disabled") === "true", tab: m.tabIndex,'
    + ' gap: Math.round(ab.left - mb.right), top: Math.round(mb.top - ab.top), title: Math.round(t.width), sid: Math.round(d.left) }; })()');
  const still = await look(A);
  assert.deepEqual([still.bell, still.act, still.label, still.busy, still.tab], [0, 'mute', 'Mute', false, -1], 'drawn, not shown, until the row is hovered; out of the Tab order like Archive');
  await page.pointer(rowSel(A) + ' .title', 'move');
  const hovered = await look(A);
  assert.equal(hovered.bell, 1, 'shown on hover: ' + JSON.stringify(hovered));
  assert.ok(hovered.gap >= 0 && hovered.gap <= 4, 'right beside Archive, to its left: ' + JSON.stringify(hovered));
  assert.deepEqual([hovered.top, hovered.title, hovered.sid], [0, still.title, still.sid], 'on Archive\'s line; the title and the id keep their place');
  await page.pointer(rowSel(A) + ' .bell');
  await page.until((x) => x.mutedRows.includes(A), 'muted at once');
  const pending = await look(A);
  assert.deepEqual([pending.act, pending.label, pending.busy], ['unmute', 'Unmute', true], 'the bell turns into Unmute and waits for a snapshot');
  await page.until(() => muteCalls().length === 1, 'the POST');
  await page.pointer(rowSel(A) + ' .bell');                  // a second press while it waits
  await sleep(400);
  assert.deepEqual(fake.calls.map((c) => c.path), ['/api/mute/' + A], 'one request, and the row did not open');
  fake.snapshot = snapshotOf([
    row(A, 'A running session with a title long enough to reach the buttons', 'idle', Object.assign({ muted: true, activityAt: ago(1) }, win(1, 'alpha'))),
    row(B, 'Other', 'idle', Object.assign({ pid: 200, activityAt: ago(2) }, win(1, 'alpha'))),
  ], { thisWindowId: 1 });
  const t0 = Date.now();
  while ((await look(A)).busy && Date.now() - t0 < 5000) await sleep(100);
  assert.deepEqual([(await look(A)).act, (await look(A)).busy], ['unmute', false], 'free once a snapshot agrees');
  await page.pointer(rowSel(A) + ' .title', 'move');
  await page.pointer(rowSel(A) + ' .bell');
  await page.until((x) => x.mutedRows.length === 0, 'unmuted at once');
  await page.until(() => muteCalls().length === 2, 'the second POST');
  assert.deepEqual(muteCalls(), ['/api/mute/' + A, '/api/unmute/' + A]);
  await page.close();
});

test('page: Mute and Unmute stay under the pointer: a second press at the same spot right after the first is that button again, never Archive and never the title', opts, async () => {
  fake.calls.length = 0;
  const snap = (muted) => snapshotOf([row(A, 'A running session with a title long enough to reach the buttons', 'idle', Object.assign({ muted, activityAt: ago(1) }, win(1, 'alpha')))], { thisWindowId: 1 });
  fake.snapshot = snap(false);
  const page = await openPage();
  await page.until((x) => x.rows.includes(A), 'the row');
  const busy = () => page.eval('(function () { var b = document.querySelector(' + JSON.stringify(rowSel(A) + ' .bell') + '); return b ? b.getAttribute("aria-disabled") === "true" : null; })()');
  const at = await page.pointer(rowSel(A) + ' .bell', 'move');
  await page.pressAt(at.x, at.y);
  await page.until((x) => x.mutedRows.includes(A), 'muted at once');
  const marks = await page.eval('Array.prototype.map.call(document.querySelectorAll(' + JSON.stringify(rowSel(A) + ' .mark') + '), function (m) { return getComputedStyle(m).visibility; })');
  assert.deepEqual(marks, ['hidden'], 'the muted mark gives way to the buttons laid over it while they show');
  await page.pressAt(at.x, at.y);                            // the hand presses again where it was
  await sleep(300);
  let s = await page.sample();
  assert.equal(s.confirmText === 'Archive?', false, 'the second press did not reach Archive');
  assert.deepEqual(fake.calls.map((c) => c.path), ['/api/mute/' + A], 'one mute and nothing else');
  fake.snapshot = snap(true);
  const t0 = Date.now();
  while ((await busy()) && Date.now() - t0 < 5000) await sleep(100);
  await page.pressAt(at.x, at.y);
  await page.until((x) => x.mutedRows.length === 0, 'unmuted at once');
  await page.pressAt(at.x, at.y);
  await sleep(300);
  s = await page.sample();
  assert.deepEqual(fake.calls.map((c) => c.path), ['/api/mute/' + A, '/api/unmute/' + A], 'the second press after Unmute did not open the session');
  await page.close();
});

test('page: after Mute on a row the window sections keep their order while the pointer stays on that row, so a second press there is that row again and not a session of another window the counts would move up; they reorder once the pointer leaves, or after 3 s', opts, async () => {
  const snap = (mutedA) => snapshotOf([
    row(A, 'Alpha waits for you, with a title long enough to reach the buttons', 'waiting', Object.assign({ muted: mutedA, activityAt: ago(1) }, win(1, 'alpha'))),
    row(B, 'Beta waits for you, with a title long enough to reach the buttons', 'waiting', Object.assign({ pid: 200, activityAt: ago(2) }, win(2, 'beta'))),
  ], { thisWindowId: 3 });
  const order = (x) => x.sections.map((sec) => sec.key);
  fake.calls.length = 0;
  fake.snapshot = snap(false);
  let page = await openPage();
  let s = await page.until((x) => x.sections.length === 2, 'two window sections');
  assert.deepEqual(order(s), ['w1', 'w2'], 'one waiting row each: by name');
  let at = await page.pointer(rowSel(A) + ' .bell', 'move');
  await page.pressAt(at.x, at.y);
  await page.until((x) => x.mutedRows.includes(A), 'muted at once');
  await sleep(150);
  assert.deepEqual(order(await page.sample()), ['w1', 'w2'], 'held while the pointer stays on the row, though alpha now counts no waiting row');
  await page.pressAt(at.x, at.y);                            // the hand presses again where it was
  await sleep(300);
  assert.deepEqual(muteCalls(), ['/api/mute/' + A], 'the second press was the same row: beta was not muted');
  fake.snapshot = snap(true);
  await page.pointer('#q', 'move');                          // the pointer leaves the row
  await page.until((x) => order(x).join() === 'w2,w1', 'beta first once the pointer left');
  await page.close();

  fake.calls.length = 0;                                     // the pointer stays: the hold ends after 3 s
  fake.snapshot = snap(false);
  page = await openPage();
  await page.until((x) => x.sections.length === 2, 'two window sections');
  at = await page.pointer(rowSel(A) + ' .bell', 'move');
  await page.pressAt(at.x, at.y);
  await page.until((x) => x.mutedRows.includes(A), 'muted at once');
  fake.snapshot = snap(true);
  const t0 = Date.now();
  await page.until((x) => order(x).join() === 'w2,w1', 'beta first after the hold');
  assert.ok(Date.now() - t0 >= 2500, 'not before about 3 s: ' + (Date.now() - t0) + ' ms');
  await page.close();
});

test('page: a window section that appears while the order is held comes after the held ones, so nothing moves under the pointer', opts, async () => {
  const rows = (mutedA, withGamma) => [
    row(A, 'Alpha waits for you, with a title long enough to reach the buttons', 'waiting', Object.assign({ muted: mutedA, activityAt: ago(1) }, win(1, 'alpha'))),
    row(B, 'Beta waits for you, with a title long enough to reach the buttons', 'waiting', Object.assign({ pid: 200, activityAt: ago(2) }, win(2, 'beta'))),
  ].concat(withGamma ? [
    row(C, 'Gamma waits too', 'waiting', Object.assign({ pid: 300, activityAt: ago(3) }, win(4, 'gamma'))),
    row(D, 'Gamma waits as well', 'waiting', Object.assign({ pid: 400, activityAt: ago(4) }, win(4, 'gamma'))),
  ] : []);
  const order = (x) => x.sections.map((sec) => sec.key).join();
  fake.calls.length = 0;
  fake.snapshot = snapshotOf(rows(false, false), { thisWindowId: 3 });
  const page = await openPage();
  await page.until((x) => order(x) === 'w1,w2', 'two window sections');
  const at = await page.pointer(rowSel(A) + ' .bell', 'move');
  await page.pressAt(at.x, at.y);
  await page.until((x) => x.mutedRows.includes(A), 'muted at once');
  fake.snapshot = snapshotOf(rows(true, true), { thisWindowId: 3 });   // a window opens with two waiting rows while the hold lasts
  const s = await page.until((x) => x.sections.length === 3, 'the new section');
  assert.equal(order(s), 'w1,w2,w4', 'the held sections keep their places; the new one, though it counts the most waiting rows, comes after them');
  await page.close();
});

test('page: while the order is held a new section of this window comes after the held ones, though it sorts first otherwise, and a new window comes after a held Elsewhere', opts, async () => {
  const rows = (mutedD, withNew) => [
    row(A, 'Alpha waits for you, with a title long enough to reach the buttons', 'waiting', Object.assign({ activityAt: ago(1) }, win(1, 'alpha'))),
    row(D, 'Started in a terminal, with a title long enough to reach the buttons', 'waiting', { pid: 400, muted: mutedD, activityAt: ago(2), window: null }),
  ].concat(withNew ? [
    row(C, 'Started in this window', 'waiting', Object.assign({ pid: 300, activityAt: ago(3) }, win(3, 'here'))),
    row(E, 'Started in another window', 'waiting', Object.assign({ pid: 500, activityAt: ago(4) }, win(4, 'gamma'))),
  ] : []);
  const order = (x) => x.sections.map((sec) => sec.key).join();
  fake.calls.length = 0;
  fake.snapshot = snapshotOf(rows(false, false), { thisWindowId: 3 });
  const page = await openPage();
  await page.until((x) => order(x) === 'w1,none', 'a window section and Elsewhere');
  const at = await page.pointer(rowSel(D) + ' .bell', 'move');
  await page.pressAt(at.x, at.y);
  await page.until((x) => x.mutedRows.includes(D), 'muted at once');
  fake.snapshot = snapshotOf(rows(true, true), { thisWindowId: 3 });   // a session starts in this window, another in a new window
  const s = await page.until((x) => x.sections.length === 4, 'the new sections');
  assert.equal(order(s), 'w1,none,w3,w4', 'the Elsewhere row stays under the pointer: this window and the new one come after the held sections');
  await page.close();
});

test('page: the bell on a row shows exactly where its menu offers Mute or Unmute: a running row, a muted one and a running row archived on the board have it, an ended row and a search row do not; a row asking Archive? has none', opts, async () => {
  fake.calls.length = 0;
  fake.snapshot = snapshotOf([
    row(A, 'Running', 'idle', Object.assign({ activityAt: ago(1) }, win(1, 'alpha'))),
    row(B, 'Archived while running', 'idle', Object.assign({ pid: 200, archived: true, archivedBy: 'board', activityAt: ago(2) }, win(1, 'alpha'))),
    row(C, 'Muted one', 'idle', Object.assign({ pid: 300, muted: true, activityAt: ago(3) }, win(1, 'alpha'))),
  ], Object.assign({ thisWindowId: 1, ended: [ended(F, 'Ended a while ago', Object.assign({ activityAt: ago(9) }, win(1, 'alpha')))] }, auto));
  const page = await openPage();
  await page.until((x) => x.rows.includes(A) && x.rows.includes(F), 'the rows');
  await page.click('#toggleArchived');
  await page.until((x) => x.archivedList.includes(B), 'the Archived list');
  const bell = (id) => page.eval('(function () { var b = document.querySelector(' + JSON.stringify(rowSel(id) + ' .bell') + '); return b ? b.getAttribute("data-act") : null; })()');
  for (const id of [A, B, C, F]) {
    const items = await page.menu(id);
    const offered = items.map((i) => i.split(':')[0]).find((i) => i === 'mute' || i === 'unmute') || null;
    assert.equal(await bell(id), offered, 'the bell of ' + id + ' and its menu ' + JSON.stringify(items));
  }
  assert.deepEqual([await bell(A), await bell(B), await bell(C), await bell(F)], ['mute', 'mute', 'unmute', null]);
  await page.pointer(rowSel(A) + ' .title', 'move');
  await page.pointer(rowSel(A) + ' .arch');
  await page.until((x) => x.confirmText === 'Archive?', 'the confirm');
  assert.equal(await bell(A), null, 'none while the row asks Archive?');
  await page.press('Escape');
  const t1 = Date.now();
  while ((await bell(A)) !== 'mute' && Date.now() - t1 < 5000) await sleep(100);
  assert.equal(await bell(A), 'mute', 'back after Escape');
  fake.search = { rows: [{ sessionId: P, title: 'Old spike', live: false, status: 'past', folder: 'x', cwd: 'C:\\x', path: 'C:\\t\\x\\p.jsonl', activityAt: ago(5000), snippets: [] }] };
  await page.search('Old');
  await page.until((x) => x.results.includes(P), 'the search row');
  assert.equal(await bell(P), null, 'a search row has none');
  fake.search = { rows: [] };
  assert.equal(muteCalls().length, 0, 'nothing muted');
  await page.close();
});

test('page (webview): a press on the bell of a row posts mute to the host and does not open the session', opts, async () => {
  const page = await openWebviewPage(snapshotOf([row(A, 'Spike', 'idle', Object.assign({ activityAt: ago(1) }, win(1, 'alpha')))], { thisWindowId: 1 }));
  await page.until((x) => x.rows.includes(A), 'the row');
  await page.pointer(rowSel(A) + ' .title', 'move');
  await page.pointer(rowSel(A) + ' .bell');
  const s = await page.until((x) => x.posted.some((m) => m.type === 'mute'), 'the message');
  assert.deepEqual(s.posted.filter((m) => m.type !== 'refresh'), [{ type: 'mute', sessionId: A }], 'only the mute');
  await page.close();
});

// -- Recycle context -----------------------------------------------------------------------

const recyclable = (id, title, extra) => row(id, title, 'idle', Object.assign({ contextTokens: 500000, recycle: { blocked: null, phase: null, reason: null } }, extra));
const recycleLook = (page, id) => page.eval('(function () { var r = document.querySelector(' + JSON.stringify(rowSel(id)) + '); var b = r.querySelector(".hov .rec"); var p = r.querySelector(".rcy");'
  + ' return { button: Boolean(b), label: b && b.getAttribute("aria-label"), phase: p && p.textContent, why: p && p.title, order: Array.prototype.map.call(r.querySelectorAll(".hov button"), function (x) { return x.className; }) }; })()');

/** The look once it is as wanted: a message to the webview arrives a moment after it is posted. */
async function recycleUntil(page, id, ok, what) {
  const t0 = Date.now();
  for (;;) {
    const look = await recycleLook(page, id);
    if (ok(look)) return look;
    if (Date.now() - t0 > 5000) throw new Error('timed out waiting for ' + what + ': ' + JSON.stringify(look));
    await sleep(40);
  }
}

test('page (webview): Recycle context is on the row and in its menu where it would work; a press posts one message, does not open the session and shows the phases to the end', opts, async () => {
  const snapOf = (recycle) => snapshotOf([recyclable(A, 'Spike', { recycle: Object.assign({ blocked: null, phase: null, reason: null }, recycle) })], { recycle: { on: true } });
  const page = await openWebviewPage(snapOf());
  await page.until((x) => x.rows.includes(A), 'the row');
  let look = await recycleLook(page, A);
  assert.deepEqual([look.button, look.label, look.phase, look.order], [true, 'Recycle context', null, ['rec', 'bell', 'arch']]);
  assert.ok((await page.menu(A)).includes('recycle'));
  await page.pointer(rowSel(A) + ' .rec');
  look = await recycleLook(page, A);
  assert.deepEqual([look.button, look.phase], [false, 'pausing…'], 'at once, and no second press');
  const seen = () => page.eval('(function () { var r = document.querySelector(' + JSON.stringify(rowSel(A)) + '); return Array.prototype.filter.call(r.querySelectorAll(".rcy, .hctx, .ctxn"), function (e) { var c = getComputedStyle(e); return c.visibility === "visible" && c.opacity === "1" && c.display !== "none"; }).map(function (e) { return e.textContent; }); })()');
  assert.deepEqual(await seen(), ['pausing…'], 'the pointer is still on the row: the strip says it, in place of the number');
  assert.ok((await page.menu(A)).includes('recycle:off'));
  for (const [phase, text] of [['saving', 'saving…'], ['compacting', 'compacting…']]) {
    await page.host({ type: 'snapshot', data: snapOf({ phase }) });
    await recycleUntil(page, A, (l) => l.phase === text && !l.button, text);
    assert.deepEqual(await seen(), [text]);
  }
  await page.host({ type: 'snapshot', data: snapOf() });
  await recycleUntil(page, A, (l) => l.button && l.phase === null, 'the row as before');
  const sent = (await page.sample()).posted.filter((m) => m.type === 'recycle' || m.type === 'open');
  assert.deepEqual(sent, [{ type: 'recycle', sessionId: A }]);
  await page.close();
});

test('page (webview): where it would not work there is no button, and the menu says why; a failure shows its reason and can be tried again', opts, async () => {
  const snap = snapshotOf([recyclable(A, 'Small', { recycle: { blocked: 'its context is under 120k tokens', phase: null, reason: null } }),
    recyclable(B, 'Failed', { pid: 200, recycle: { blocked: null, phase: 'failed', reason: 'the session did not compact' } })], { recycle: { on: true } });
  const page = await openWebviewPage(snap);
  await page.until((x) => x.rows.includes(B), 'the rows');
  assert.equal((await recycleLook(page, A)).button, false);
  assert.ok((await page.menu(A)).includes('recycle:off'));
  const title = await page.eval('(function () { var r = document.querySelector(' + JSON.stringify(rowSel(A)) + '); openMenu(r, { right: 200, y: 50, top: 30 }); var t = document.querySelector("#menu [data-act=recycle]").title; closeMenu(false); return t; })()');
  assert.equal(title, 'not now: its context is under 120k tokens');
  const look = await recycleLook(page, B);
  assert.deepEqual([look.button, look.phase, look.why], [true, 'not recycled', 'not recycled: the session did not compact']);
  await page.close();
});

test('page (webview): while it is off a press only asks the host; a No leaves the row as it was, a refusal says why', opts, async () => {
  const page = await openWebviewPage(snapshotOf([recyclable(A, 'Spike')], { recycle: { on: false } }));
  await page.until((x) => x.rows.includes(A), 'the row');
  await page.pointer(rowSel(A) + ' .rec');
  assert.equal((await recycleLook(page, A)).phase, null, 'the question is open: nothing is recycled yet');
  await page.host({ type: 'recycleResult', sessionId: A, ok: false, code: 'cancelled', message: '' });
  await page.host({ type: 'recycleResult', sessionId: A, ok: false, code: 'turned-on', message: '' });
  await page.host({ type: 'recycleResult', sessionId: A, ok: false, code: 'blocked', message: 'it waits for your answer first' });
  const s = await page.until((x) => x.notice !== null, 'the notice');
  assert.equal(s.notice, 'not recycled: it waits for your answer first', 'the two before it gave none');
  await page.close();
});

test('page: the browser page does not offer Recycle context, and neither does a platform without it', opts, async () => {
  fake.snapshot = snapshotOf([recyclable(A, 'Spike')], { recycle: { on: true } });
  const page = await openPage();
  await page.until((x) => x.rows.includes(A), 'the row');
  assert.equal((await recycleLook(page, A)).button, false);
  assert.equal((await page.menu(A)).some((i) => i.startsWith('recycle')), false);
  await page.close();
  const mac = await openWebviewPage(snapshotOf([recyclable(A, 'Spike', { recycle: null })], { recycle: null }));
  await mac.until((x) => x.rows.includes(A), 'the row');
  assert.equal((await recycleLook(mac, A)).button, false);
  await mac.close();
});

test('page (webview): the row of the session you are in is highlighted, as in Claude Code\'s list, and follows the host\'s activeSession; none when the host names none', opts, async () => {
  const page = await openWebviewPage(snapshotOf([
    row(A, 'Spike', 'idle', Object.assign({ activityAt: ago(1) }, win(1, 'alpha'))),
    row(B, 'Other', 'waiting', Object.assign({ pid: 200, activityAt: ago(2) }, win(1, 'alpha'))),
  ], { thisWindowId: 1 }));
  await page.until((x) => x.rows.length === 2, 'the rows');
  const look = () => page.eval('Array.prototype.map.call(document.querySelectorAll("#sections .row[data-session]"), function (r) { return r.getAttribute("data-session") + "=" + (r.classList.contains("active") ? "active" : "") + "/" + (r.getAttribute("aria-current") || "") + "/" + getComputedStyle(r).backgroundColor; })');
  const lookUntil = async (pred, what) => { const t0 = Date.now(); let v = null; while (Date.now() - t0 < 5000) { v = await look(); if (pred(v)) return v; await sleep(50); } throw new Error('timed out waiting for ' + what + ': ' + JSON.stringify(v)); };
  const before = await look();
  assert.ok(before.every((x) => /=\/\//.test(x)), 'none before the host names one: ' + before);
  await page.host({ type: 'activeSession', sessionId: A });
  const lit = await lookUntil((v) => v.some((x) => x.startsWith(A + '=active/true/')), 'A highlighted');
  const bg = (id, list) => list.find((x) => x.startsWith(id)).split('/').pop();
  assert.notEqual(bg(A, lit), bg(A, before), 'a background of its own');
  await page.host({ type: 'activeSession', sessionId: B });
  const moved = await lookUntil((v) => v.some((x) => x.startsWith(B + '=active/true/')), 'B highlighted');
  assert.equal(moved.find((x) => x.startsWith(A)).includes('active'), false, 'one row at a time');
  assert.notEqual(bg(B, moved), bg(B, before), 'over the tint of a waiting row too');
  await page.host({ type: 'activeSession', sessionId: null });
  await lookUntil((v) => v.every((x) => !x.includes('=active')), 'none');
  await page.close();
});

test('page: an ended row\'s title is drawn in the readable grey of the id and the time, dimmer than a live title', opts, async () => {
  fake.calls.length = 0;
  fake.snapshot = snapshotOf([row(A, 'Running along', 'idle')], Object.assign({ ended: [ended(F, 'Ended a while ago', { activityAt: ago(9) })] }, auto));
  const page = await openPage();
  await page.until((x) => x.rows.length === 2, 'the rows');
  const colours = await page.eval('(function () { var c = function (sel) { return getComputedStyle(document.querySelector(sel)).color; }; return { ended: c(' + JSON.stringify(rowSel(F) + ' .title') + '), id: c(' + JSON.stringify(rowSel(F) + ' .sid') + '), live: c(' + JSON.stringify(rowSel(A) + ' .title') + ') }; })()');
  assert.equal(colours.ended, colours.id, 'the same grey as the id: ' + JSON.stringify(colours));
  assert.notEqual(colours.ended, colours.live, 'dimmer than a live title');
  await page.close();
});

test('page: every session archived on the board, running or ended, waits in the Archived list at the bottom; a hovered row there shows Unarchive, which sends the unarchive at once; a session archived only in Claude Code has no Unarchive', opts, async () => {
  fake.calls.length = 0;
  fake.snapshot = snapshotOf([
    row(A, 'Archived while running', 'idle', { archived: true, archivedBy: 'board', activityAt: ago(2) }),
    row(B, 'Archived in Claude Code', 'idle', { pid: 200, archived: true, archivedBy: 'claude-code', activityAt: ago(3) }),
    row(C, 'Still here', 'idle', { pid: 300, activityAt: ago(1) }),
  ], Object.assign({ ended: [], archivedEnded: [ended(F, 'Archived after it ended', { archived: true, archivedBy: 'board', activityAt: ago(9) })] }, auto));
  const page = await openPage();
  let s = await page.until((x) => x.rows.includes(C), 'the board');
  assert.deepEqual([s.rows, s.toggleArchived], [[C], 'Show 3 archived'], 'the ended one counts too, and none of them sits in a window section');
  await page.click('#toggleArchived');
  s = await page.until((x) => x.archivedList.length === 3, 'the Archived list');
  assert.deepEqual(s.archivedList.slice().sort(), [A, B, F].sort());
  const button = (id) => page.eval('(function () { var b = document.querySelector(\'#l-archived .row[data-session="' + id + '"] .arch\'); return b ? b.getAttribute("data-act") : null; })()');
  assert.deepEqual([await button(A), await button(F), await button(B)], ['unarchive', 'unarchive', null], 'Unarchive where the board can undo it');
  await page.pointer('#l-archived ' + rowSel(F) + ' .title', 'move');
  await page.pointer('#l-archived ' + rowSel(F) + ' .arch');
  await page.until(() => fake.calls.some((c) => c.path === '/api/unarchive/' + F), 'the unarchive of the ended one');
  await page.pointer('#l-archived ' + rowSel(A) + ' .title', 'move');
  await page.pointer('#l-archived ' + rowSel(A) + ' .arch');
  await page.until(() => fake.calls.some((c) => c.path === '/api/unarchive/' + A), 'the unarchive of the running one');
  assert.equal(fake.calls.some((c) => c.path.startsWith('/api/end/')), false, 'nothing ended');
  await page.close();
});

// -- groups ------------------------------------------------------------------------------------

const G1 = '0a0a0a0a-1111-4111-8111-111111111111';
const G2 = '0b0b0b0b-2222-4222-8222-222222222222';
const G3 = '0c0c0c0c-3333-4333-8333-333333333333';
const groupsCalls = () => fake.calls.filter((c) => c.path === '/api/groups').map((c) => c.body);
const grp = (id, name, order, extra) => Object.assign({ id, name, order, folded: false, members: 0 }, extra);
const tags = (page) => page.eval('Array.prototype.map.call(document.querySelectorAll("#sections .row[data-session]"), function (r) { var t = r.querySelector(".wtag"); return r.getAttribute("data-session") + "=" + (t ? t.textContent : ""); })');
const headOf = (gid) => '#sections .section-head[data-group-id="' + gid + '"]';

test('page: the groups of this window come first in their order, above a rule; a head in normal case with the badge and the count; a grouped row leaves its window section and names its window when that is another one; an empty group says how to fill it; a group whose members are all hidden says 0 of N, below the windows', opts, async () => {
  fake.calls.length = 0;
  fake.snapshot = snapshotOf([
    row(A, 'Here and grouped', 'idle', Object.assign({ groupId: G1, activityAt: ago(2) }, win(1, 'alpha'))),
    row(B, 'There and grouped', 'waiting', Object.assign({ pid: 200, groupId: G1, activityAt: ago(5) }, win(2, 'beta'))),
    row(C, 'Here alone', 'idle', Object.assign({ pid: 300 }, win(1, 'alpha'))),
    row(D, 'There alone', 'idle', Object.assign({ pid: 400 }, win(2, 'beta'))),
    row(E, 'Nowhere grouped', 'idle', { pid: 500, groupId: G1, window: null, activityAt: ago(9) }),
  ], { thisWindowId: 1, groups: [grp(G3, 'Hidden', 2, { members: 3 }), grp(G1, 'Release', 0, { members: 3 }), grp(G2, 'Empty', 1)] });
  const page = await openPage();
  const s = await page.until((x) => x.sections.length === 5, 'three groups and two windows');
  assert.deepEqual(s.sections.map((x) => [x.key, x.label, x.n, x.badge]), [
    ['g' + G1, 'Release', '3', '1'], ['g' + G2, 'Empty', '0', null], ['w1', 'alpha', '1', null], ['w2', 'beta', '1', null], ['g' + G3, 'Hidden', '0 of 3', null],
  ]);
  assert.deepEqual(s.sections[0].rows, [A, B, E], 'by their last message, whatever their window');
  assert.deepEqual([s.sections[2].rows, s.sections[3].rows], [[C], [D]], 'a window lists only its rows in no group');
  assert.deepEqual((await tags(page)).filter((t) => [A, B, E].some((id) => t.startsWith(id))).sort(), [A + '=', B + '=beta', E + '=Elsewhere'].sort(), 'another window\'s row names its window');
  const look = await page.eval('(function () { var h = document.querySelector(' + JSON.stringify(headOf(G1) + ' .label') + '); var cs = getComputedStyle(h); var rule = document.querySelector("#sections .grule"); var next = rule && rule.nextElementSibling;'
    + ' return { size: cs.fontSize, weight: cs.fontWeight, upper: cs.textTransform, rule: Boolean(rule), after: next ? next.getAttribute("data-section") : null, empty: (document.querySelector(\'[data-section="g' + G2 + '"] .gempty\') || {}).textContent || null, hidden: document.querySelector(\'[data-section="g' + G3 + '"] .gempty\') !== null }; })()');
  assert.deepEqual(look, { size: '13px', weight: '600', upper: 'none', rule: true, after: 'w1', empty: 'No sessions yet: drag one here or use Move to group', hidden: false });
  await page.close();
});

test('page: a group with a session of this window stands above the windows, also when that one has ended and the switch hides it; the others stand below them, also one whose only session here is archived; an empty one is on top; a page of no window keeps all of them on top', opts, async () => {
  fake.calls.length = 0;
  fake.groups = groupsOk;
  const G4 = '0d0d0d0d-4444-4444-8444-444444444444', G5 = '0e0e0e0e-5555-4555-8555-555555555555', G6 = '0f0f0f0f-6666-4666-8666-666666666666';
  const snap = (extra) => snapshotOf([
    row(A, 'There', 'waiting', Object.assign({ groupId: G1 }, win(2, 'beta'))),
    row(B, 'Mixed, here', 'idle', Object.assign({ pid: 200, groupId: G2 }, win(1, 'alpha'))),
    row(C, 'Mixed, there', 'idle', Object.assign({ pid: 300, groupId: G2 }, win(2, 'beta'))),
    row(D, 'Here alone', 'idle', Object.assign({ pid: 400 }, win(1, 'alpha'))),
    row(E, 'There too', 'idle', Object.assign({ pid: 500, groupId: G5 }, win(2, 'beta'))),
    row(P, 'Put away here', 'idle', Object.assign({ pid: 600, groupId: G5, archived: true, archivedBy: 'board' }, win(1, 'alpha'))),
  ], Object.assign({ thisWindowId: 1, order: { show: 'running' }, ended: [ended(F, 'Ended here', Object.assign({ groupId: G3 }, win(1, 'alpha')))],
    groups: [grp(G1, 'There', 0, { members: 1 }), grp(G2, 'Mixed', 1, { members: 2 }), grp(G5, 'Archived here', 2, { members: 2 }), grp(G3, 'Ended', 3, { members: 1 }), grp(G4, 'Empty', 4), grp(G6, 'Closed windows', 5, { members: 2 })] }, extra));
  fake.snapshot = snap();
  const page = await openPage();
  let s = await page.until((x) => x.sections.length === 7, 'six groups and this window');
  assert.deepEqual(s.sections.map((x) => x.label), ['Mixed', 'Ended', 'Empty', 'alpha', 'There', 'Archived here', 'Closed windows'], 'both blocks in the order of the groups');
  assert.deepEqual(await page.eval('Array.prototype.map.call(document.querySelectorAll("#sections > *"), function (e) { return e.classList.contains("grule") ? "rule" : e.classList.contains("home-drop") ? "drop" : (e.querySelector(".label") || {}).textContent; })'),
    ['Mixed', 'Ended', 'Empty', 'rule', 'alpha', 'drop', 'rule', 'There', 'Archived here', 'Closed windows'], 'a rule on both sides of the windows, and the place to drop a row back into its window stays beside them');
  // Move up and Move down stay in the block: the neighbour is the next group on screen, not the next one in the shared order
  await page.pointer(headOf(G2) + ' .label', 'right');
  s = await page.until((x) => x.menuOpen === 'g' + G2 && x.menuItems.length === 4, 'the menu of the first one on top');
  assert.deepEqual(s.menuItems.slice(1, 3), ['gup:off', 'gdown']);
  await page.pointer('#menu .mi[data-act="gdown"]', 'click', false);
  s = await page.until((x) => x.sections[0].label === 'Ended', 'moved past the next one of its block');
  assert.deepEqual(s.sections.map((x) => x.label), ['Ended', 'Mixed', 'Empty', 'alpha', 'There', 'Archived here', 'Closed windows']);
  await page.until(() => groupsCalls().length === 1, 'the POST');
  assert.deepEqual(groupsCalls()[0], { op: 'order', orders: { [G1]: 0, [G5]: 1, [G3]: 2, [G2]: 3, [G4]: 4, [G6]: 5 } });
  await page.pointer(headOf(G1) + ' .label', 'right');
  s = await page.until((x) => x.menuOpen === 'g' + G1 && x.menuItems.length === 4, 'the menu of the first one below');
  assert.deepEqual(s.menuItems.slice(1, 3), ['gup:off', 'gdown']);
  await page.press('Escape');
  // the last session taken out: the group is empty at once, so it does not drop below the windows until the next poll
  fake.snapshot = snap({ order: { show: 'auto' } });
  await page.until((x) => x.rows.includes(F), 'the ended row');
  await page.eval('sendGroups({ op: "move", sessionId: ' + JSON.stringify(F) + ', group: null }, function (o) { o.member(' + JSON.stringify(F) + ', null); }, null); true');
  s = await page.until((x) => !x.sections.find((sec) => sec.label === 'Ended').rows.includes(F), 'out of the group');
  assert.ok(s.sections.findIndex((x) => x.label === 'Ended') < s.sections.findIndex((x) => x.label === 'alpha'), 'still on top');
  await page.close();
  fake.snapshot = snap({ thisWindowId: null });
  const none = await openPage();
  s = await none.until((x) => x.sections.length === 7, 'the board without a window');
  assert.deepEqual(s.sections.map((x) => x.label), ['There', 'Mixed', 'Archived here', 'Ended', 'Empty', 'Closed windows', 'alpha']);
  assert.equal(await none.eval('document.querySelectorAll("#sections .grule").length'), 1);
  await none.close();
});

test('page: + group opens a name field that keeps its text and caret through polls; Enter shows the group at once and posts create; Escape drops it; an empty Enter makes "New group"; a name over 60 characters is refused before anything is sent', opts, async () => {
  fake.calls.length = 0;
  fake.groups = groupsOk;
  fake.snapshot = snapshotOf([row(A, 'Spike', 'idle')], { groups: [] });
  const page = await openPage();
  await page.until((x) => x.rows.includes(A), 'the row');
  await page.pointer('#addGroup');
  await sleep(150);
  assert.equal(await page.eval('document.activeElement.className'), 'gname', 'the field has the focus');
  await page.insert('Release 0.2');
  await polls(3);
  assert.deepEqual(await page.eval('[document.activeElement.className, document.activeElement.value, document.activeElement.selectionStart]'), ['gname', 'Release 0.2', 11], 'the polls drew it back with its text and caret');
  await page.insert('3');
  await page.press('Enter');
  let s = await page.until((x) => x.sections.some((sec) => sec.label === 'Release 0.23'), 'the group at once');
  await page.until(() => groupsCalls().length === 1, 'the POST');
  const made = groupsCalls()[0];
  assert.deepEqual([made.op, made.name, made.order, /^[0-9a-f-]{36}$/.test(made.id)], ['create', 'Release 0.23', 0, true]);
  assert.equal(await page.eval('document.activeElement.getAttribute("data-act")'), 'gfold', 'the focus on the new head');
  fake.snapshot = snapshotOf([row(A, 'Spike', 'idle')], { groups: [grp(made.id, 'Release 0.23', 0)] });
  await page.pointer('#addGroup');
  await page.insert('drop me');
  await page.press('Escape');
  s = await page.until((x) => !x.sections.some((sec) => sec.editing), 'the field gone');
  assert.equal(groupsCalls().length, 1, 'Escape sends nothing');
  await page.pointer('#addGroup');
  await page.insert('x'.repeat(61));
  await page.press('Enter');
  await sleep(200);
  assert.equal(await page.eval('(document.querySelector("#sections .gcap") || {}).textContent'), 'at most 60 characters');
  assert.deepEqual([await page.eval('document.activeElement.value.length'), groupsCalls().length], [61, 1], 'the text stays, nothing sent');
  await page.eval('document.activeElement.select(); true');
  await page.press('Backspace');
  await page.press('Enter');
  await page.until(() => groupsCalls().length === 2, 'the empty name');
  assert.deepEqual([groupsCalls()[1].name, groupsCalls()[1].order], ['New group', 1]);
  fake.snapshot = snapshotOf([row(A, 'Spike', 'idle')], { groups: [] });
  await page.close();
});

test('page: a create the server refuses comes back as the field with the text and the reason, also after a snapshot; a create while a filter hides every row still shows its field', opts, async () => {
  fake.calls.length = 0;
  fake.groups = () => ({ status: 400, body: { ok: false, error: 'at most 50 groups' } });
  fake.snapshot = snapshotOf([row(A, 'Spike', 'idle')], { groups: [] });
  const page = await openPage();
  await page.until((x) => x.rows.includes(A), 'the row');
  await page.type('nothing matches this');
  await page.until((x) => x.rows.length === 0, 'the filter hides the row');
  await page.pointer('#addGroup');
  await page.insert('Fifty first');
  assert.equal(await page.eval('Boolean(document.querySelector("#sections .gname")) && getComputedStyle(document.querySelector("#sections .gname")).display !== "none"'), true, 'the field shows through the filter');
  await page.press('Enter');
  const s = await page.until((x) => x.notice !== null, 'the refusal');
  assert.equal(s.notice, 'group change failed: at most 50 groups');
  await polls(2);
  assert.deepEqual(await page.eval('[document.querySelector("#sections .gname").value, (document.querySelector("#sections .gcap") || {}).textContent, document.activeElement.className]'), ['Fifty first', 'at most 50 groups', 'gname'], 'the text and the reason, after a snapshot too');
  assert.equal((await page.sample()).sections.filter((sec) => !sec.editing).length, 0, 'no group drawn for it');
  fake.groups = groupsOk;
  await page.close();
});

test('page (the test helper): act refuses a menu item that does not show, since no hand could press it', opts, async () => {
  fake.snapshot = snapshotOf([row(A, 'Spike', 'idle')]);
  const page = await openPage();
  await page.until((x) => x.rows.includes(A), 'the row');
  await page.eval('(function () { var st = document.createElement("style"); st.textContent = \'#menu .mi[data-act="details"] { visibility: hidden; }\'; document.head.appendChild(st); return true; })()');
  await assert.rejects(page.act(A, 'details'), /details is hidden in the menu/);
  await page.close();
});

test('page: a create that made the group but could not put its row in it brings the field back; Enter there, even before the next poll, puts the row in that group and makes no second one', opts, async () => {
  fake.calls.length = 0;
  let made = null;
  const rows = () => [row(A, 'Spike', 'idle'), row(B, 'Other', 'idle', { pid: 200 })];
  fake.groups = (body) => {
    if (body.op !== 'create') return groupsOk();
    made = body;
    fake.snapshot = snapshotOf(rows(), { groups: [grp(made.id, 'Triage', 0)] });   // its group file was written
    return { status: 500, body: { ok: false, error: 'the group was made, but the session was not put in it: EACCES' } };
  };
  fake.snapshot = snapshotOf(rows(), { groups: [] });
  const page = await openPage();
  await page.until((x) => x.rows.length === 2, 'the rows');
  await page.eval('POLL_MS = 60000; true');                  // the page's own poll as good as off: only a snapshot it asks for can show the group
  await sleep(400);
  await page.act(B, 'groups');
  await page.until((x) => x.menuItems[0] === 'back', 'the drill-in');
  await page.pointer('#menu .mi[data-act="tonew"]', 'click', false);
  await sleep(150);
  await page.insert('Triage');
  await page.press('Enter');
  await page.until((x) => x.notice !== null, 'the failure part way');
  await sleep(600);                                          // no poll in this time: the page asked for a snapshot itself
  assert.deepEqual(await page.eval('[document.activeElement.className, document.activeElement.value]'), ['gname', 'Triage'], 'the field is back with its text');
  await page.press('Enter');
  await page.until(() => groupsCalls().length === 2, 'the second request');
  assert.deepEqual(groupsCalls()[1], { op: 'move', sessionId: B, group: made.id }, 'B goes into the group that was made; no second create');
  await page.until((x) => (x.sections.find((sec) => sec.key === 'g' + made.id) || { rows: [] }).rows.includes(B), 'B in Triage at once');
  assert.equal((await page.sample()).sections.some((sec) => sec.editing), false, 'the field is gone');
  fake.groups = groupsOk;
  fake.snapshot = snapshotOf(rows(), { groups: [] });
  await page.close();
});

test('page: a create that put its row in the group but could not clear the row\'s old lock: Enter in the field that comes back sends the move again, which clears it', opts, async () => {
  fake.calls.length = 0;
  let made = null;
  const rows = (gid) => [row(A, 'Spike', 'idle'), row(B, 'Other', 'idle', Object.assign({ pid: 200 }, gid ? { groupId: gid } : {}))];
  fake.groups = (body) => {
    if (body.op !== 'create') return groupsOk();
    made = body;
    fake.snapshot = snapshotOf(rows(made.id), { groups: [grp(made.id, 'Triage', 0, { members: 1 })] });   // group and membership written
    return { status: 500, body: { ok: false, error: 'the group was made and the session put in it, but its old lock was not cleared: EBUSY' } };
  };
  fake.snapshot = snapshotOf(rows(null), { groups: [] });
  const page = await openPage();
  await page.until((x) => x.rows.length === 2, 'the rows');
  await page.act(B, 'groups');
  await page.until((x) => x.menuItems[0] === 'back', 'the drill-in');
  await page.pointer('#menu .mi[data-act="tonew"]', 'click', false);
  await sleep(150);
  await page.insert('Triage');
  await page.press('Enter');
  await page.until((x) => x.notice !== null, 'the failure part way');
  await page.until((x) => (x.sections.find((sec) => sec.key === 'g' + made.id) || { rows: [] }).rows.includes(B), 'B in the group, from the snapshot');
  assert.equal(await page.eval('document.activeElement.className'), 'gname', 'the field is back');
  await page.press('Enter');
  await page.until(() => groupsCalls().length === 2, 'the repair');
  assert.deepEqual(groupsCalls()[1], { op: 'move', sessionId: B, group: made.id }, 'a move into the group it is in already: the store clears the old lock');
  fake.groups = groupsOk;
  fake.snapshot = snapshotOf(rows(null), { groups: [] });
  await page.close();
});

test('page: a slow poll that answers after the snapshot a failed create asked for is dropped, so the group it made stays and Enter in the field finishes it', opts, async () => {
  fake.calls.length = 0;
  let made = null;
  const rows = () => [row(A, 'Spike', 'idle'), row(B, 'Other', 'idle', { pid: 200 })];
  fake.groups = (body) => {
    if (body.op !== 'create') return groupsOk();
    made = body;
    fake.snapshot = snapshotOf(rows(), { groups: [grp(made.id, 'Triage', 0)] });   // its group file was written
    return { status: 500, body: { ok: false, error: 'the group was made, but the session was not put in it: EACCES' } };
  };
  fake.snapshot = snapshotOf(rows(), { groups: [] });
  const page = await openPage();
  await page.until((x) => x.rows.length === 2, 'the rows');
  await page.eval('POLL_MS = 60000; true');                  // the page's own poll as good as off
  await sleep(400);
  await page.act(B, 'groups');
  await page.until((x) => x.menuItems[0] === 'back', 'the drill-in');
  await page.pointer('#menu .mi[data-act="tonew"]', 'click', false);
  await sleep(150);
  await page.insert('Triage');
  let slow = true;
  fake.slowSnapshot = () => (slow ? ((slow = false), 1200) : 0);
  await page.eval('askSnapshot(); true');                    // a poll on its way: it answers late, with the board before the create
  await sleep(100);
  await page.press('Enter');                                 // the create fails part way; the page asks for a snapshot, which answers at once
  await page.until((x) => x.notice !== null, 'the failure part way');
  await sleep(1600);                                         // the late answer is in by now
  fake.slowSnapshot = null;
  assert.equal((await page.sample()).sections.some((sec) => sec.key === 'g' + made.id && !sec.editing), true, 'the group stays on the page');
  await page.press('Enter');
  await page.until(() => groupsCalls().length === 2, 'the second request');
  assert.deepEqual(groupsCalls()[1], { op: 'move', sessionId: B, group: made.id }, 'B goes into the group that was made; no second create');
  fake.groups = groupsOk;
  fake.snapshot = snapshotOf(rows(), { groups: [] });
  await page.close();
});

test('page (browser): a poll that fails after a newer one drew the board does not put the outage banner over it', opts, async () => {
  fake.calls.length = 0;
  fake.snapshot = snapshotOf([row(A, 'Spike', 'idle')]);
  const page = await openPage();
  await page.until((x) => x.rows.length === 1, 'the row');
  await page.eval('POLL_MS = 60000; true');                  // the page's own poll as good as off
  await sleep(400);
  let drop = true;
  fake.dropSnapshot = () => (drop ? ((drop = false), 800) : 0);
  await page.eval('askSnapshot(); true');                    // this one is broken off after 800 ms
  await sleep(100);
  fake.snapshot = snapshotOf([row(A, 'Spike', 'idle'), row(B, 'Other', 'idle', { pid: 200 })]);
  await page.eval('askSnapshot(); true');                    // a newer one answers at once
  await page.until((x) => x.rows.length === 2, 'the newer board');
  await sleep(1200);                                         // the older one has failed by now
  fake.dropSnapshot = null;
  assert.equal(await page.eval('document.getElementById("banner").className'), 'banner', 'no outage banner over the board the newer answer drew');
  assert.equal((await page.sample()).rows.length, 2, 'the newer board stays');
  await page.close();
});

test('page: a retry of a half made group under a new name renames it and moves the row; when the move fails again, the field comes back to try once more', opts, async () => {
  fake.calls.length = 0;
  let made = null;
  let name = 'Triage';
  const rows = () => [row(A, 'Spike', 'idle'), row(B, 'Other', 'idle', { pid: 200 })];
  fake.groups = (body) => {
    if (body.op === 'create') {
      made = body;
      fake.snapshot = snapshotOf(rows(), { groups: [grp(made.id, name, 0)] });
      return { status: 500, body: { ok: false, error: 'the group was made, but the session was not put in it: EACCES' } };
    }
    if (body.op === 'rename') { name = body.name; fake.snapshot = snapshotOf(rows(), { groups: [grp(made.id, name, 0)] }); return groupsOk(); }
    return { status: 500, body: { ok: false, error: 'EACCES: members' } };   // the move fails again
  };
  fake.snapshot = snapshotOf(rows(), { groups: [] });
  const page = await openPage();
  await page.until((x) => x.rows.length === 2, 'the rows');
  await page.act(B, 'groups');
  await page.until((x) => x.menuItems[0] === 'back', 'the drill-in');
  await page.pointer('#menu .mi[data-act="tonew"]', 'click', false);
  await sleep(150);
  await page.insert('Triage');
  await page.press('Enter');
  await page.until((x) => x.notice !== null, 'the failure part way');
  await page.until((x) => x.sections.some((sec) => sec.key === 'g' + made.id && !sec.editing), 'the group from the snapshot');
  await sleep(300);
  assert.equal(await page.eval('document.activeElement.className'), 'gname', 'the field is back');
  await page.eval('document.activeElement.select(); true');
  await page.insert('Triage 2');
  await page.press('Enter');
  await page.until(() => groupsCalls().length === 3, 'the move and the rename');
  assert.deepEqual(groupsCalls().slice(1).map((c) => c.op).sort(), ['move', 'rename']);
  await page.until((x) => x.notice !== null && /EACCES: members/.test(x.notice), 'the move failed');
  await sleep(300);
  assert.deepEqual(await page.eval('[document.activeElement.className, document.activeElement.value]'), ['gname', 'Triage 2'], 'the field is back, so the move can be tried again');
  fake.groups = groupsOk;
  fake.snapshot = snapshotOf(rows(), { groups: [] });
  await page.close();
});

test('page: a retry of a half made group under a new name whose move goes through and whose rename fails brings the field back with the new name, as a plain rename does', opts, async () => {
  fake.calls.length = 0;
  let made = null;
  const rows = () => [row(A, 'Spike', 'idle'), row(B, 'Other', 'idle', { pid: 200 })];
  fake.groups = (body) => {
    if (body.op === 'create') {
      made = body;
      fake.snapshot = snapshotOf(rows(), { groups: [grp(made.id, 'Triage', 0)] });
      return { status: 500, body: { ok: false, error: 'the group was made, but the session was not put in it: EACCES' } };
    }
    if (body.op === 'rename') return { status: 500, body: { ok: false, error: 'EACCES: groups' } };   // the rename fails
    return groupsOk();                                                                               // the move goes through
  };
  fake.snapshot = snapshotOf(rows(), { groups: [] });
  const page = await openPage();
  await page.until((x) => x.rows.length === 2, 'the rows');
  await page.act(B, 'groups');
  await page.until((x) => x.menuItems[0] === 'back', 'the drill-in');
  await page.pointer('#menu .mi[data-act="tonew"]', 'click', false);
  await sleep(150);
  await page.insert('Triage');
  await page.press('Enter');
  await page.until((x) => x.notice !== null, 'the failure part way');
  await page.until((x) => x.sections.some((sec) => sec.key === 'g' + made.id && !sec.editing), 'the group from the snapshot');
  await sleep(300);
  assert.equal(await page.eval('document.activeElement.className'), 'gname', 'the field is back');
  await page.eval('document.activeElement.select(); true');
  await page.insert('Triage 2');
  await page.press('Enter');
  await page.until(() => groupsCalls().length === 3, 'the move and the rename');
  await page.until((x) => x.notice !== null && /EACCES: groups/.test(x.notice), 'the rename failed');
  await sleep(300);
  assert.deepEqual(await page.eval('[document.activeElement.className, document.activeElement.value]'), ['gname', 'Triage 2'], 'the field is back with the name that was typed');
  fake.groups = groupsOk;
  fake.snapshot = snapshotOf(rows(), { groups: [] });
  await page.close();
});

test('page: while a session is ending, its menu offers Mute disabled, as Archive and End are and as the row hides its bell', opts, async () => {
  fake.snapshot = snapshotOf([row(A, 'Spike', 'idle')]);
  const page = await openPage();
  await page.until((x) => x.rows.includes(A), 'the row');
  await page.eval('(function () { state.pendingEnd[' + JSON.stringify(A) + '] = { kind: "pending", archive: false }; render(); return true; })()');
  assert.equal(await page.eval('Boolean(document.querySelector(' + JSON.stringify(rowSel(A) + ' .bell') + '))'), false, 'the row hides its bell');
  await page.openMenu(A);
  const items = await page.eval('Array.prototype.map.call(document.querySelectorAll("#menu .mi[data-act=mute], #menu .mi[data-act=end]"), function (b) { return b.getAttribute("data-act") + ":" + (b.getAttribute("aria-disabled") === "true" || b.disabled === true); })');
  assert.deepEqual(items, ['mute:true', 'end:true']);
  await page.close();
});

test('page: Move to group in a row\'s menu puts the row in the group at once and posts move; Remove from group takes it back; New group… makes a group with the row in it', opts, async () => {
  fake.calls.length = 0;
  fake.groups = groupsOk;
  const base = () => [row(A, 'Spike', 'idle'), row(B, 'Other', 'idle', { pid: 200 })];
  fake.snapshot = snapshotOf(base(), { groups: [grp(G1, 'Release', 0), grp(G2, 'Docs', 1)] });
  const page = await openPage();
  await page.until((x) => x.rows.length === 2, 'the rows');
  await page.act(A, 'groups');
  let s = await page.until((x) => x.menuItems[0] === 'back', 'the drill-in');
  assert.deepEqual(s.menuItems, ['back', 'tomove', 'tomove', 'tonew'], 'back, each group, New group…');
  await page.pointer('#menu .mi[data-to="' + G2 + '"]', 'click', false);
  s = await page.until((x) => (x.sections.find((sec) => sec.key === 'g' + G2) || { rows: [] }).rows.includes(A), 'A in Docs at once');
  assert.deepEqual(s.sections.find((sec) => sec.key === 'w1').rows, [B], 'gone from its window');
  await page.until(() => groupsCalls().length === 1, 'the POST');
  assert.deepEqual(groupsCalls()[0], { op: 'move', sessionId: A, group: G2 });
  fake.snapshot = snapshotOf([row(A, 'Spike', 'idle', { groupId: G2 }), row(B, 'Other', 'idle', { pid: 200 })], { groups: [grp(G1, 'Release', 0), grp(G2, 'Docs', 1, { members: 1 })] });
  await page.act(A, 'groups');
  s = await page.until((x) => x.menuItems[0] === 'back', 'the drill-in again');
  assert.deepEqual(s.menuItems, ['back', 'tomove', 'tomove', 'tonew', 'tomove'], 'now with Remove from group');
  assert.equal(await page.eval('document.querySelector(\'#menu .mi[data-to="' + G2 + '"]\').getAttribute("aria-checked")'), 'true', 'a check on its group');
  await page.pointer('#menu .mi[data-to=""]', 'click', false);
  s = await page.until((x) => (x.sections.find((sec) => sec.key === 'w1') || { rows: [] }).rows.includes(A), 'back in its window');
  await page.until(() => groupsCalls().length === 2, 'the second POST');
  assert.deepEqual(groupsCalls()[1], { op: 'move', sessionId: A, group: null });
  fake.snapshot = snapshotOf(base(), { groups: [grp(G1, 'Release', 0), grp(G2, 'Docs', 1)] });
  await page.act(B, 'groups');
  await page.until((x) => x.menuItems[0] === 'back', 'the drill-in for B');
  await page.pointer('#menu .mi[data-act="tonew"]', 'click', false);
  await sleep(150);
  assert.equal(await page.eval('document.activeElement.className'), 'gname');
  await page.insert('Triage');
  await page.press('Enter');
  s = await page.until((x) => x.sections.some((sec) => sec.label === 'Triage' && sec.rows.includes(B)), 'the new group with B in it');
  await page.until(() => groupsCalls().length === 3, 'the create');
  const c = groupsCalls()[2];
  assert.deepEqual([c.op, c.name, c.order, c.assign], ['create', 'Triage', 2, B]);
  await page.close();
});

test('page: a group\'s menu renames it (empty Enter keeps the name), moves it up and down and deletes it after Delete? (its rows go back to their windows at once); on a focused head F2 renames and Shift+F10 opens the menu, also after a poll', opts, async () => {
  fake.calls.length = 0;
  fake.groups = groupsOk;
  const snap = (groups) => snapshotOf([row(A, 'Spike', 'idle', { groupId: G1 }), row(B, 'Other', 'idle', { pid: 200 })], { groups });
  fake.snapshot = snap([grp(G1, 'Release', 0, { members: 1 }), grp(G2, 'Docs', 1)]);
  const page = await openPage();
  await page.until((x) => x.sections.length === 3, 'two groups and a window');
  await page.pointer(headOf(G1) + ' .label', 'right');
  let s = await page.until((x) => x.menuOpen === 'g' + G1 && x.menuItems.length === 4, 'the group menu');
  assert.deepEqual(s.menuItems, ['grename', 'gup:off', 'gdown', 'gdelete'], 'Move up is off for the first group');
  await page.pointer('#menu .mi[data-act="gdown"]', 'click', false);
  s = await page.until((x) => x.sections[0].key === 'g' + G2, 'moved down at once');
  await page.until(() => groupsCalls().length === 1, 'the POST');
  assert.deepEqual(groupsCalls()[0], { op: 'order', orders: { [G2]: 0, [G1]: 1 } });
  fake.snapshot = snap([grp(G1, 'Release', 1, { members: 1 }), grp(G2, 'Docs', 0)]);
  await page.eval('document.querySelector(' + JSON.stringify(headOf(G1) + ' [data-act="gfold"]') + ').focus(); true');
  await polls(2);
  assert.equal(await page.eval('document.activeElement.closest(".section-head").getAttribute("data-group-id")'), G1, 'the head keeps the focus through polls');
  await page.press('F2');
  await sleep(150);
  assert.deepEqual(await page.eval('[document.activeElement.className, document.activeElement.value]'), ['gname', 'Release']);
  await page.press('End');
  await page.insert(' 0.23');
  assert.deepEqual(await page.eval('[document.activeElement.className, document.activeElement.value, state.edit && state.edit.draft]'), ['gname', 'Release 0.23', 'Release 0.23'], 'typed into the field');
  await polls(2);
  assert.deepEqual(await page.eval('[document.activeElement.className, document.activeElement.value, state.edit && state.edit.draft]'), ['gname', 'Release 0.23', 'Release 0.23'], 'still there after the polls');
  await page.press('Enter');
  s = await page.until((x) => x.sections.some((sec) => sec.label === 'Release 0.23'), 'renamed at once');
  await page.until(() => groupsCalls().length === 2, 'the rename');
  assert.deepEqual(groupsCalls()[1], { op: 'rename', id: G1, name: 'Release 0.23' });
  fake.snapshot = snap([grp(G1, 'Release 0.23', 1, { members: 1 }), grp(G2, 'Docs', 0)]);
  await page.press('F2');
  await page.eval('document.activeElement.select(); true');
  await page.press('Backspace');
  await page.press('Enter');
  await polls(1);
  s = await page.sample();
  assert.deepEqual([s.sections.find((sec) => sec.key === 'g' + G1).label, groupsCalls().length], ['Release 0.23', 2], 'an empty name keeps the old one, nothing sent');
  await page.press('F10', 8);
  s = await page.until((x) => x.menuItems.length === 4, 'Shift+F10 on the head');
  await page.pointer('#menu .mi[data-act="gdelete"]', 'click', false);
  await sleep(150);
  assert.equal(await page.eval('document.activeElement.textContent'), 'Delete?', 'it asks, with the focus');
  await page.press('Enter');
  s = await page.until((x) => !x.sections.some((sec) => sec.key === 'g' + G1), 'gone at once');
  assert.deepEqual(s.sections.find((sec) => sec.key === 'w1').rows.slice().sort(), [A, B].sort(), 'its row is back in its window');
  await page.until(() => groupsCalls().length === 3, 'the delete');
  assert.deepEqual(groupsCalls()[2], { op: 'delete', id: G1 });
  await page.close();
});

test('page: a lock counts only in its own container: a window lock does not place a grouped row; a lock made inside a group is sent with within', opts, async () => {
  fake.calls.length = 0;
  const rows = [
    row(A, 'Alpha', 'idle', { groupId: G1, activityAt: ago(1), lockSlot: 1, lockGroup: null }),
    row(B, 'Beta', 'idle', { pid: 200, groupId: G1, activityAt: ago(2), lockSlot: 0, lockGroup: G1 }),
    row(C, 'Gamma', 'idle', { pid: 300, groupId: G1, activityAt: ago(3) }),
  ];
  fake.snapshot = snapshotOf(rows, { groups: [grp(G1, 'Release', 0, { members: 3 })] });
  const page = await openPage();
  let s = await page.until((x) => x.sections.length === 1, 'the group');
  assert.deepEqual([s.sections[0].rows, s.locked], [[B, A, C], [B]], 'B at its group slot; A\'s window lock does not count here');
  await page.act(C, 'lock');
  await page.until(() => locksCalls().length === 1, 'the POST');
  assert.deepEqual(locksCalls()[0], { set: { [C]: 2 }, move: {}, clear: [], within: G1 });
  await page.close();
});

// -- drag and drop with groups -----------------------------------------------------------------

/** A board with a group of two (one of another window, locked second), an empty group and two windows. */
function dragBoard(extra) {
  return snapshotOf([
    row(A, 'Alpha', 'idle', Object.assign({ groupId: G1, activityAt: ago(1) }, win(1, 'alpha'))),
    row(B, 'Beta', 'idle', Object.assign({ pid: 200, groupId: G1, activityAt: ago(2), lockSlot: 1, lockGroup: G1 }, win(2, 'beta'))),
    row(C, 'Gamma', 'idle', Object.assign({ pid: 300, activityAt: ago(3) }, win(1, 'alpha'))),
    row(D, 'Delta', 'idle', Object.assign({ pid: 400, activityAt: ago(4) }, win(1, 'alpha'))),
    row(Q, 'Elsewhere window', 'idle', Object.assign({ pid: 600, activityAt: ago(5) }, win(2, 'beta'))),
  ], Object.assign({ thisWindowId: 1, groups: [grp(G1, 'Release', 0, { members: 2 }), grp(G2, 'Empty', 1)] }, extra));
}

test('page: a row dropped between the rows of a group joins it, locked at that place, and the group\'s locks it shifts move with it; one dropped on a group\'s head joins it unlocked; the head of its own group and another window\'s section refuse it', opts, async () => {
  fake.calls.length = 0;
  fake.groups = groupsOk;
  fake.snapshot = dragBoard();
  const page = await openPage();
  let s = await page.until((x) => x.sections.length === 4, 'two groups and two windows');
  assert.deepEqual([secOf(s, 'g' + G1).rows, secOf(s, 'w1').rows, s.locked], [[A, B], [C, D], [B]]);
  let r = await page.dragTo(C, { row: A, before: true });
  assert.deepEqual([r.allowed, r.marks], [true, 1], 'a row of another list takes the drop and is marked');
  s = await page.until((x) => secOf(x, 'g' + G1).rows.length === 3, 'C in the group at once');
  assert.deepEqual([secOf(s, 'g' + G1).rows, secOf(s, 'w1').rows, s.locked.slice().sort(), s.dropMarks], [[C, A, B], [D], [B, C].sort(), 0]);
  await page.until(() => groupsCalls().length === 1, 'the POST');
  assert.deepEqual(groupsCalls()[0], { op: 'move', sessionId: C, group: G1, lock: { slot: 0, move: { [B]: 2 } } });
  assert.equal(locksCalls().length, 0, 'one request: the move carries its locks');
  fake.snapshot = dragBoard();
  fake.snapshot.sessions[1].lockSlot = 2;
  Object.assign(fake.snapshot.sessions[2], { groupId: G1, lockSlot: 0, lockGroup: G1 });
  fake.snapshot.groups[0].members = 3;
  r = await page.dragTo(D, { head: G2 });
  assert.deepEqual([r.allowed, r.into, r.marks], [true, 1, 0], 'a group head takes the drop and is marked as a whole');
  s = await page.until((x) => secOf(x, 'g' + G2).rows.includes(D), 'D in the empty group at once');
  assert.equal(await page.eval('document.querySelector(\'[data-section="g' + G2 + '"] .gempty\') === null'), true, 'the empty line is gone');
  assert.equal(s.locked.includes(D), false, 'not locked');
  await page.until(() => groupsCalls().length === 2, 'the second POST');
  assert.deepEqual(groupsCalls()[1], { op: 'move', sessionId: D, group: G2 });
  r = await page.dragTo(A, { head: G1 });
  assert.deepEqual([r.allowed, r.into], [false, 0], 'its own group\'s head: refused');
  r = await page.dragTo(A, { section: 'w2' });
  assert.equal(r.allowed, false, 'another window\'s section head: refused');
  r = await page.dragTo(A, { row: Q, before: true });
  assert.deepEqual([r.allowed, r.marks], [false, 0], 'a row of another window\'s section: refused');
  await sleep(300);
  assert.equal(groupsCalls().length, 2, 'nothing sent for a refused drop');
  await page.close();
});

test('page: a grouped row dropped on its own window section leaves the group (between rows: locked there; on the head: unlocked); the last grouped row of a window with no section shows a stand-in only during its drag, without replacing the row it drags', opts, async () => {
  fake.calls.length = 0;
  fake.groups = groupsOk;
  const rows = () => [
    row(A, 'Alpha', 'idle', Object.assign({ groupId: G1, activityAt: ago(1) }, win(1, 'alpha'))),
    row(B, 'Beta', 'idle', Object.assign({ pid: 200, groupId: G1, activityAt: ago(2) }, win(1, 'alpha'))),
    row(C, 'Gamma', 'idle', Object.assign({ pid: 300, activityAt: ago(3) }, win(1, 'alpha'))),
    row(D, 'Delta', 'idle', Object.assign({ pid: 400, groupId: G1, activityAt: ago(4) }, win(2, 'beta'))),
  ];
  fake.snapshot = snapshotOf(rows(), { thisWindowId: 1, groups: [grp(G1, 'Release', 0, { members: 3 })] });
  const page = await openPage();
  let s = await page.until((x) => x.sections.length === 2, 'the group and this window');
  assert.deepEqual([secOf(s, 'g' + G1).rows, secOf(s, 'w1').rows, secOf(s, 'w2')], [[A, B, D], [C], undefined]);
  const homeShown = () => page.eval('(function () { var h = document.querySelector(\'#sections .home-drop[data-home="w2"]\'); if (!h) return null; var r = h.getBoundingClientRect(); return r.width > 0 && r.height > 0; })()');
  assert.equal(await homeShown(), false, 'the stand-in for window 2 is drawn hidden');
  let r = await page.dragTo(A, { row: C, before: false });
  assert.deepEqual([r.allowed, r.marks], [true, 1], 'a row of its own window takes it');
  s = await page.until((x) => secOf(x, 'w1').rows.length === 2, 'A back in its window at once');
  assert.deepEqual([secOf(s, 'w1').rows, s.locked], [[C, A], [A]], 'after C and locked there');
  await page.until(() => groupsCalls().length === 1, 'the POST');
  assert.deepEqual(groupsCalls()[0], { op: 'move', sessionId: A, group: null, lock: { slot: 1, move: {} } });
  fake.snapshot = snapshotOf(rows().map((x) => x.sessionId === A ? Object.assign(x, { groupId: null, lockSlot: 1, lockGroup: null }) : x), { thisWindowId: 1, groups: [grp(G1, 'Release', 0, { members: 2 })] });
  r = await page.dragTo(B, { section: 'w1' });
  assert.deepEqual([r.allowed, r.into], [true, 1], 'its window\'s head takes it');
  s = await page.until((x) => secOf(x, 'w1').rows.includes(B), 'B back in its window');
  assert.equal(s.locked.includes(B), false, 'unlocked');
  await page.until(() => groupsCalls().length === 2, 'the second POST');
  assert.deepEqual(groupsCalls()[1], { op: 'move', sessionId: B, group: null });
  fake.snapshot = snapshotOf(rows().map((x) => x.sessionId === A ? Object.assign(x, { groupId: null, lockSlot: 1, lockGroup: null }) : x.sessionId === B ? Object.assign(x, { groupId: null }) : x), { thisWindowId: 1, groups: [grp(G1, 'Release', 0, { members: 1 })] });
  await page.dragStart(D);
  r = await page.dragOver({ home: 'w2' });
  assert.deepEqual([r.allowed, r.shown, r.into, r.sameSource], [true, true, 1, true], 'the stand-in shows and takes the drop; the dragged row is the same element');
  r = await page.dragOver({ home: 'w1' });
  assert.ok(r.error, 'no stand-in for a window that shows its section');
  await page.dropOn({ home: 'w2' });
  await page.dragEnd();
  s = await page.until((x) => secOf(x, 'w2') && secOf(x, 'w2').rows.includes(D), 'D back in its window');
  await page.until(() => groupsCalls().length === 3, 'the third POST');
  assert.deepEqual(groupsCalls()[2], { op: 'move', sessionId: D, group: null });
  fake.snapshot = snapshotOf(rows().map((x) => Object.assign(x, { groupId: null }, x.sessionId === A ? { lockSlot: 1, lockGroup: null } : {})), { thisWindowId: 1, groups: [grp(G1, 'Release', 0)] });
  await page.dragStart(C);
  assert.equal(await page.eval('document.querySelectorAll("#sections .home-drop").length === 0 || Array.prototype.every.call(document.querySelectorAll("#sections .home-drop"), function (h) { return h.getBoundingClientRect().height === 0; })'), true, 'a row in no group shows no stand-in');
  await page.dragEnd();
  await page.close();
});

test('page: while a filter hides a group, a drag shows its head, which takes the drop', opts, async () => {
  fake.calls.length = 0;
  fake.groups = groupsOk;
  fake.snapshot = dragBoard();
  const page = await openPage();
  await page.until((x) => x.sections.length === 4, 'the board');
  await page.type('Gamma');
  await page.until((x) => x.rows.length === 1, 'the filter');
  const headShown = () => page.eval('(function () { var h = document.querySelector(' + JSON.stringify(headOf(G2)) + '); return Boolean(h) && h.getBoundingClientRect().height > 0; })()');
  assert.equal(await headShown(), false, 'the empty group is hidden by the filter');
  await page.dragStart(C);
  assert.equal(await headShown(), true, 'its head shows during the drag');
  const r = await page.dragOver({ head: G2 });
  assert.deepEqual([r.allowed, r.sameSource], [true, true]);
  await page.dropOn({ head: G2 });
  await page.dragEnd();
  await page.until(() => groupsCalls().length === 1, 'the POST');
  assert.deepEqual(groupsCalls()[0], { op: 'move', sessionId: C, group: G2 });
  await page.close();
});

test('page: a move by a drop that the server refuses puts the row back and says why; a drop after the dragged session left the board sends nothing and says so', opts, async () => {
  fake.calls.length = 0;
  fake.groups = () => ({ status: 400, body: { ok: false, error: 'no such group (deleted in another window?)' } });
  fake.snapshot = dragBoard();
  const page = await openPage();
  await page.until((x) => x.sections.length === 4, 'the board');
  await page.dragTo(C, { row: A, before: false });
  let s = await page.until((x) => x.notice !== null, 'the refusal');
  assert.equal(s.notice, 'group change failed: no such group (deleted in another window?)');
  s = await page.until((x) => secOf(x, 'w1').rows.includes(C), 'C back in its window');
  assert.deepEqual([secOf(s, 'g' + G1).rows, s.locked], [[A, B], [B]], 'the group and its locks as they were');
  fake.groups = groupsOk;
  const before = groupsCalls().length;
  await page.dragStart(D);
  fake.snapshot = snapshotOf(dragBoard().sessions.filter((x) => x.sessionId !== D), { thisWindowId: 1, groups: dragBoard().groups });
  await polls(2);
  const r = await page.dragOver({ head: G2 });
  assert.equal(r.allowed, true);
  await page.dropOn({ head: G2 });
  await page.dragEnd();
  s = await page.until((x) => x.notice === 'the session is gone', 'the notice');
  await sleep(300);
  assert.equal(groupsCalls().length, before, 'nothing sent');
  await page.close();
});

test('page (webview): a drop into a group posts one groups message with the move and its lock', opts, async () => {
  const page = await openWebviewPage(dragBoard());
  await page.until((x) => x.sections.length === 4, 'the board');
  const r = await page.dragTo(C, { row: B, before: false });
  assert.equal(r.allowed, true);
  const s = await page.until((x) => x.posted.some((m) => m.type === 'groups'), 'the message');
  const msg = s.posted.filter((m) => m.type === 'groups')[0];
  assert.deepEqual(msg, { type: 'groups', op: 'move', sessionId: C, group: G1, lock: { slot: 2, move: {} }, seq: msg.seq });
  assert.equal(s.posted.some((m) => m.type === 'locks'), false, 'no separate locks message');
  await page.close();
});

test('page: a failed group change undoes itself, says why under its head and in the notice', opts, async () => {
  fake.calls.length = 0;
  fake.groups = () => ({ status: 500, body: { ok: false, error: 'EACCES: groups' } });
  fake.snapshot = snapshotOf([row(A, 'Spike', 'idle', { groupId: G1 })], { groups: [grp(G1, 'Release', 0, { members: 1 })] });
  const page = await openPage();
  await page.until((x) => x.sections.length === 1, 'the group');
  await page.pointer(headOf(G1) + ' [data-act="gfold"]');
  const s = await page.until((x) => x.notice !== null, 'the notice');
  assert.equal(s.notice, 'group change failed: EACCES: groups');
  assert.deepEqual([s.sections[0].folded, await page.eval('(document.querySelector(' + JSON.stringify('[data-section="g' + G1 + '"] .gerr') + ') || {}).textContent')], [false, 'EACCES: groups'], 'unfolded again, the reason under its head');
  fake.groups = groupsOk;
  await page.close();
});

test('page (webview): group changes go to the host as groups messages with a seq; a failed groupsResult undoes the change and asks for a snapshot', opts, async () => {
  const page = await openWebviewPage(snapshotOf([row(A, 'Spike', 'idle'), row(B, 'Other', 'idle', { pid: 200 })], { groups: [grp(G1, 'Release', 0)] }));
  await page.act(A, 'groups');
  await page.until((x) => x.menuItems[0] === 'back', 'the drill-in');
  await page.pointer('#menu .mi[data-to="' + G1 + '"]', 'click', false);
  let s = await page.until((x) => x.posted.some((m) => m.type === 'groups'), 'the message');
  const msg = s.posted.filter((m) => m.type === 'groups')[0];
  assert.deepEqual(msg, { type: 'groups', op: 'move', sessionId: A, group: G1, seq: msg.seq });
  assert.ok((s.sections.find((sec) => sec.key === 'g' + G1) || { rows: [] }).rows.includes(A), 'in the group at once');
  const refreshes = s.posted.filter((m) => m.type === 'refresh').length;
  await page.host({ type: 'groupsResult', ok: false, seq: msg.seq, message: 'not a session id' });
  s = await page.until((x) => x.notice !== null, 'the notice');
  assert.deepEqual([s.notice, s.sections.find((sec) => sec.key === 'w1').rows.slice().sort(), s.posted.filter((m) => m.type === 'refresh').length], ['group change failed: not a session id', [A, B].sort(), refreshes + 1]);
  await page.close();
});

// -- design: light themes and narrow side bars --------------------------------------------------

/** The contrast of two "rgb(r, g, b)" colours, as WCAG counts it. */
function contrast(a, b) {
  const lum = (c) => {
    const [r, g, bl] = c.match(/\d+(\.\d+)?/g).slice(0, 3).map(Number).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); });
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m);
  return (x + 0.05) / (y + 0.05);
}

test('page: a session whose model has its own compact window is measured against that one', opts, async () => {
  fake.snapshot = snapshotOf([
    row(A, 'Own window', 'idle', { contextTokens: 340000, contextLimits: { compact: 1000000, save: 920000 } }),
    row(B, 'Own window, no number', 'idle', { pid: 200, contextTokens: 340000, contextLimits: { compact: null, save: null } }),
    row(C, 'The board\'s', 'idle', { pid: 300, contextTokens: 95000, contextLimits: null }),
  ]);
  const page = await openPage();
  await page.until((x) => x.rows.length === 3, 'the rows');
  assert.deepEqual(await page.eval('[' + [A, B, C].map((id) => 'document.querySelector(' + JSON.stringify(rowSel(id) + ' .hctx') + ')').join(', ') + '].map(function (e) { return [e.textContent, e.className]; })'),
    [['34%', 'hctx '], ['340k', 'hctx '], ['95%', 'hctx warn']]);
  await page.close();
});

test('page (webview): in a light theme the context number of a hovered row reaches 4.5:1 past the save line and at the compact line', opts, async () => {
  const snap = snapshotOf([row(A, 'Past the save line', 'idle', { contextTokens: 95000 }), row(B, 'At the compact line', 'idle', { pid: 200, contextTokens: 100000 })]);
  const page = await openWebviewPage(snap);
  await page.until((x) => x.rows.length === 2, 'the rows');
  await page.eval('document.documentElement.style.setProperty("--vscode-sideBar-background", "#f8f8f8"); document.documentElement.style.setProperty("--vscode-list-hoverBackground", "#e8e8e8"); document.body.classList.add("vscode-light"); true');
  for (const [id, sel, want] of [[A, '.hctx.warn', 'rgb(125, 78, 0)'], [B, '.hctx.crit', 'rgb(185, 28, 40)']]) {
    await page.pointer(rowSel(id) + ' .title', 'move');
    const seen = await page.eval('(function () { var r = document.querySelector(' + JSON.stringify(rowSel(id)) + '), h = r.querySelector(' + JSON.stringify(sel) + '); return { colour: getComputedStyle(h).color, shown: getComputedStyle(h).opacity === "1", under: getComputedStyle(r).backgroundColor }; })()');
    assert.deepEqual(seen, { colour: want, shown: true, under: 'rgb(232, 232, 232)' }, sel);
    assert.ok(contrast(seen.colour, seen.under) >= 4.5, sel + ' reaches ' + contrast(seen.colour, seen.under).toFixed(2) + ':1');
  }
  await page.pointer('#counts', 'move');
  assert.equal(await page.eval('getComputedStyle(document.querySelector(' + JSON.stringify(rowSel(A) + ' .ctxn.warn') + ')).color'), 'rgb(125, 78, 0)', 'the number that stays on the row');
  await page.close();
});

test('page (webview): in a light theme the amber and red fill of a usage bar stands out from its track, at least 3:1', opts, async () => {
  const snap = snapshotOf([row(A, 'Any', 'idle')]);
  snap.usage.windows = { five_hour: { label: '5h', usedPct: 85, resetsAt: null, expired: false }, seven_day: { label: '7d', usedPct: 95, resetsAt: null, expired: false } };
  const page = await openWebviewPage(snap);
  await page.until((x) => x.rows.length === 1, 'the row');
  await page.eval('document.body.classList.add("vscode-light"); true');
  for (const lvl of ['warn', 'crit']) {
    const [fill, track] = await page.eval('(function () { var i = document.querySelector(".usage .bar > i.' + lvl + '"); return [getComputedStyle(i).backgroundColor, getComputedStyle(i.parentNode).backgroundColor]; })()');
    assert.ok(contrast(fill, track) >= 3, lvl + ' reaches ' + contrast(fill, track).toFixed(2) + ':1');
  }
  await page.close();
});

test('page: a row of another window moved into an empty group takes the group below the windows at once; Details of an ended row give its context; over the limit it reads 100%', opts, async () => {
  fake.calls.length = 0;
  fake.groups = groupsOk;
  fake.snapshot = snapshotOf([
    row(A, 'Here', 'idle', Object.assign({ contextTokens: 140000 }, win(1, 'alpha'))),
    row(B, 'There', 'idle', Object.assign({ pid: 200 }, win(2, 'beta'))),
  ], Object.assign({ thisWindowId: 1, groups: [grp(G1, 'Empty', 0)], ended: [ended(F, 'Ended', Object.assign({ contextTokens: 62000 }, win(1, 'alpha')))] }, auto));
  const page = await openPage();
  let s = await page.until((x) => x.sections.length === 3, 'the group and two windows');
  assert.equal(s.sections[0].label, 'Empty');
  assert.equal(await page.eval('document.querySelector(' + JSON.stringify(rowSel(A) + ' .hctx') + ').textContent'), '100%');
  await page.act(F, 'details');
  s = await page.until((x) => x.details.length === 1, 'the details');
  assert.ok(s.details[0].includes('context62.0k of 100k (62%)'), s.details[0]);
  await page.eval('sendGroups({ op: "move", sessionId: ' + JSON.stringify(B) + ', group: ' + JSON.stringify(G1) + ' }, function (o) { o.member(' + JSON.stringify(B) + ', ' + JSON.stringify(G1) + '); }, null); true');
  s = await page.until((x) => x.sections.some((sec) => sec.label === 'Empty' && sec.rows.includes(B)), 'B in the group');
  assert.equal(s.sections[s.sections.length - 1].label, 'Empty', 'below the windows before the next poll');
  await page.close();
});

test('page: every session is in a group: a rule stands only between two blocks that are there', opts, async () => {
  const blocks = '(function () { return Array.prototype.map.call(document.querySelectorAll("#sections > *"), function (e) { return e.classList.contains("grule") ? "rule" : e.classList.contains("home-drop") ? null : (e.querySelector(".label") || {}).textContent; }).filter(Boolean); })()';
  const here = row(A, 'Here', 'idle', Object.assign({ groupId: G1 }, win(1, 'here')));
  const there = row(B, 'There', 'idle', Object.assign({ pid: 200, groupId: G2 }, win(2, 'there')));
  const release = grp(G1, 'Release', 0, { members: 1 }), later = grp(G2, 'Later', 1, { members: 1 });
  for (const [rows, groups, want] of [
    [[here, there], [release, later], ['Release', 'rule', 'Later']],
    [[there], [later], ['Later']],
    [[here], [release], ['Release']],
  ]) {
    fake.snapshot = snapshotOf(rows, { thisWindowId: 1, groups });
    const page = await openPage();
    await page.until((x) => x.rows.length === rows.length, 'the rows');
    assert.deepEqual(await page.eval(blocks), want);
    await page.close();
  }
});

test('page (webview): in a light theme the lights take the darker shades, each at least 3:1 against the side bar', opts, async () => {
  const snap = snapshotOf([
    row(A, 'Waits', 'waiting'), row(B, 'Works', 'busy', { pid: 200 }), row(C, 'Answered', 'idle', { pid: 300, unseen: true, unseenAt: Date.now() }), row(D, 'Rests', 'idle', { pid: 400 }),
  ], { ended: [ended(E, 'Was open', { kept: true })], order: { show: 'auto' } });
  const page = await openWebviewPage(snap);
  await page.until((x) => x.rows.length === 5, 'the rows');
  await page.eval('document.body.classList.add("vscode-light"); document.body.style.background = "#f8f8f8"; true');
  const colours = await page.eval('(function () { var c = function (id, prop) { return getComputedStyle(document.querySelector(\'.row[data-session="\' + id + \'"] .light\'), "::before")[prop]; };'
    + ' return { waiting: c(' + JSON.stringify(A) + ', "backgroundColor"), busy: c(' + JSON.stringify(B) + ', "backgroundColor"), unseen: c(' + JSON.stringify(C) + ', "borderTopColor"), idle: c(' + JSON.stringify(D) + ', "backgroundColor"), kept: c(' + JSON.stringify(E) + ', "borderTopColor") }; })()');
  assert.deepEqual(colours, { waiting: 'rgb(154, 103, 0)', busy: 'rgb(9, 105, 218)', unseen: 'rgb(26, 127, 55)', idle: 'rgb(107, 114, 128)', kept: 'rgb(107, 114, 128)' });
  for (const [state, colour] of Object.entries(colours)) assert.ok(contrast(colour, 'rgb(248, 248, 248)') >= 3, state + ' ' + colour + ' reaches ' + contrast(colour, 'rgb(248, 248, 248)').toFixed(2) + ':1');
  await page.eval('document.body.classList.remove("vscode-light"); true');
  const dark = await page.eval('getComputedStyle(document.querySelector(\'.row[data-session="' + B + '"] .light\'), "::before").backgroundColor');
  assert.equal(dark, 'rgb(74, 158, 255)', 'a dark theme keeps the board\'s own blue');
  await page.close();
});

test('page: at 300 and 400 px a grouped, locked, muted row of another window keeps a title of 100 px or more and nothing overflows, in the side bar and in a narrow browser window; the context number goes below a 340 px row; hovered, its Mute and Archive start right of the light', opts, async () => {
  const snap = snapshotOf([
    row(A, 'A rather long title for a session that works on the parser and its tests', 'idle', Object.assign({ name: 'session-dashboard-with-a-long-name-3f', groupId: G1, lockSlot: 0, lockGroup: G1, muted: true, contextTokens: 95000 }, win(2, 'a-window-with-a-long-name'))),
    row(B, 'Short', 'idle', Object.assign({ pid: 200 }, win(1, 'here'))),
  ], { thisWindowId: 1, groups: [grp(G1, 'Release', 0, { members: 1 })] });
  for (const webview of [true, false]) {
    for (const width of [300, 400]) {
      fake.snapshot = snap;
      const page = webview ? await openWebviewPage(snap) : await openPage();
      await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile: false }, page.sessionId);
      await page.until((x) => x.rows.includes(A), 'the rows');
      await sleep(300);
      const m = await page.eval('(function () { var r = document.querySelector(' + JSON.stringify(rowSel(A)) + '); var line = r.querySelector(".line"); var w = function (sel) { var e = r.querySelector(sel); return e ? Math.round(e.getBoundingClientRect().width) : 0; };'
        + ' var ctx = r.querySelector(".ctxn");'
        + ' return { line: Math.round(line.clientWidth), overflow: line.scrollWidth - line.clientWidth, title: w(".title"), tag: w(".wtag"), id: w(".sid"), lock: w(".mark.lock"), mute: w(".mark.muted"), ctx: ctx ? getComputedStyle(ctx).display : null, page: document.documentElement.scrollWidth - document.documentElement.clientWidth }; })()');
      const where = (webview ? 'side bar' : 'browser') + ' at ' + width + ' px: ' + JSON.stringify(m);
      assert.ok(m.title >= 100, 'the title keeps 100 px or more, ' + where);
      assert.equal(m.overflow <= 0 && m.page <= 0, true, 'nothing overflows, ' + where);
      assert.ok(m.id >= 40 && m.lock === 11 && m.mute === 11, 'the id and the marks never shrink, ' + where);
      assert.equal(m.ctx === 'none', m.line < 340, 'the context number only in a row of 340 px or more, ' + where);
      await page.pointer(rowSel(A) + ' .title', 'move');
      const h = await page.eval('(function () { var r = document.querySelector(' + JSON.stringify(rowSel(A)) + '); var line = r.querySelector(".line"); var hov = r.querySelector(".hov").getBoundingClientRect(); var light = r.querySelector(".light").getBoundingClientRect();'
        + ' return { buttons: r.querySelectorAll(".hov button").length, shown: Number(getComputedStyle(r.querySelector(".hov .bell")).opacity), left: Math.round(hov.left), light: Math.round(light.right), overflow: line.scrollWidth - line.clientWidth }; })()');
      assert.deepEqual([h.buttons, h.shown, h.overflow <= 0], [2, 1, true], 'hovered: Mute and Archive shown, nothing overflows, ' + where + ' ' + JSON.stringify(h));
      assert.ok(h.left > h.light, 'the two buttons start right of the light, ' + where + ' ' + JSON.stringify(h));
      await page.close();
    }
  }
});

// -- the picture of the board ------------------------------------------------------------------

const GOLDEN_PNG = path.join(__dirname, 'golden', 'board-300.png');
const GOLDEN_META = path.join(__dirname, 'golden', 'board-300.json');
const GOLDEN_LEVELS = 16;          // a pixel differs when a channel is off by more than this
const GOLDEN_SHARE = 0.005;        // and at most this share of the pixels may differ

/*
 * A fixed board drawn at 300 px with reduced motion (no pulse, no glide), taken as a PNG and
 * compared with tests/golden/board-300.png inside the same headless page (two canvases, no
 * dependency). SB_BLESS=1 takes a new picture on purpose. Text is drawn by the browser, so a
 * picture is compared only under the Chrome major version it was taken with; under another the
 * case is skipped and says why.
 */
test('page: the board at 300 px matches its picture (two groups, every light and mark, a waiting row, an error line); SB_BLESS=1 takes a new one', opts, async (t) => {
  const version = (await cdp.send('Browser.getVersion')).product;
  const major = (version.match(/\/(\d+)\./) || [])[1] || version;
  const bless = process.env.SB_BLESS === '1';
  let meta = null;
  try { meta = JSON.parse(fs.readFileSync(GOLDEN_META, 'utf8')); } catch (_) { meta = null; }
  if (!bless && !meta) assert.fail('no picture yet: run the page suite once with SB_BLESS=1');
  if (!bless && meta.chromeMajor !== major) { t.skip('the picture was taken under Chrome ' + meta.chromeMajor + ', this is Chrome ' + major); return; }
  const snap = snapshotOf([], { thisWindowId: 1, order: { show: 'auto' } });
  const at = snap.at;
  snap.groups = [grp(G1, 'Release 0.23', 0, { members: 2 }), grp(G2, 'Docs', 1)];
  snap.sessions = [
    row(A, 'Permission for the release script', 'waiting', Object.assign({ groupId: G1, statusUpdatedAt: at - 4 * 60000, activityAt: at - 4 * 60000 }, win(2, 'cuvis-next'))),
    row(B, 'Builds the installer', 'busy', Object.assign({ pid: 200, name: 'cuvis-ai-8f', groupId: G1, workingSince: at - 100000, activityAt: at - 100000, lockSlot: 1, lockGroup: G1 }, win(1, 'cuvis-ai'))),
    row(C, 'Archive the old runs', 'idle', Object.assign({ pid: 300, name: 'cuvis-ai-dd', activityAt: at - 3 * 60000 }, win(1, 'cuvis-ai'))),
    row(D, 'Lentils notebook answered', 'idle', Object.assign({ pid: 400, unseen: true, unseenAt: at - 2 * 60000, activityAt: at - 2 * 60000, contextTokens: 95000 }, win(1, 'cuvis-ai'))),
    row(E, 'Muted watcher', 'idle', Object.assign({ pid: 500, muted: true, activityAt: at - 30 * 60000 }, win(1, 'cuvis-ai'))),
  ];
  snap.ended = [
    ended(F, 'Was open at the restart', Object.assign({ kept: true, activityAt: at - 6 * 60000 }, win(1, 'cuvis-ai'))),
    ended(N, 'Long done', Object.assign({ activityAt: at - 90 * 60000 }, win(1, 'cuvis-ai'))),
  ];
  snap.usage = { state: 'ok', at, ageSeconds: 0, subscriptionType: 'max', windows: { five_hour: { label: '5h', usedPct: 42, resetsAt: null, expired: false } }, account: { loggedIn: true, email: 'dev@example.com' }, accountError: null };
  fake.snapshot = snap;
  const page = await openPage();
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 300, height: 900, deviceScaleFactor: 1, mobile: false }, page.sessionId);
  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] }, page.sessionId);
  await page.until((x) => x.rows.length === 7, 'the board');
  await page.pointer('#counts', 'move');
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 299, y: 899, button: 'none' }, page.sessionId);
  await page.eval('endError(' + JSON.stringify(C) + ', "archive failed: EACCES"); if (document.activeElement) document.activeElement.blur(); true');
  await sleep(400);
  const height = await page.eval('document.documentElement.scrollHeight');
  const shot = (await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip: { x: 0, y: 0, width: 300, height, scale: 1 } }, page.sessionId)).data;
  if (bless) {
    fs.mkdirSync(path.dirname(GOLDEN_PNG), { recursive: true });
    fs.writeFileSync(GOLDEN_PNG, Buffer.from(shot, 'base64'));
    fs.writeFileSync(GOLDEN_META, JSON.stringify({ chromeMajor: major, chrome: version, width: 300, height, takenAt: new Date().toISOString().slice(0, 10) }, null, 2) + '\n');
    await page.close();
    return;
  }
  const want = fs.readFileSync(GOLDEN_PNG).toString('base64');
  const diff = await page.eval('(function (a, b) { var load = function (src) { return new Promise(function (ok, no) { var i = new Image(); i.onload = function () { ok(i); }; i.onerror = no; i.src = "data:image/png;base64," + src; }); };'
    + ' return Promise.all([load(a), load(b)]).then(function (im) { if (im[0].width !== im[1].width || im[0].height !== im[1].height) return { size: [im[0].width, im[0].height, im[1].width, im[1].height] };'
    + ' var px = function (i) { var c = document.createElement("canvas"); c.width = i.width; c.height = i.height; var g = c.getContext("2d"); g.drawImage(i, 0, 0); return g.getImageData(0, 0, i.width, i.height).data; };'
    + ' var x = px(im[0]), y = px(im[1]), off = 0; for (var k = 0; k < x.length; k += 4) { if (Math.abs(x[k] - y[k]) > ' + GOLDEN_LEVELS + ' || Math.abs(x[k + 1] - y[k + 1]) > ' + GOLDEN_LEVELS + ' || Math.abs(x[k + 2] - y[k + 2]) > ' + GOLDEN_LEVELS + ') off++; }'
    + ' return { off: off, total: x.length / 4 }; }); })(' + JSON.stringify(shot) + ', ' + JSON.stringify(want) + ')');
  if (diff.size) {
    fs.writeFileSync(GOLDEN_PNG.replace(/\.png$/, '.actual.png'), Buffer.from(shot, 'base64'));
    assert.fail('the board is ' + diff.size[0] + 'x' + diff.size[1] + ' px, its picture ' + diff.size[2] + 'x' + diff.size[3] + ' (this one saved as board-300.actual.png; SB_BLESS=1 takes it as the new picture)');
  }
  const share = diff.off / diff.total;
  if (share > GOLDEN_SHARE) fs.writeFileSync(GOLDEN_PNG.replace(/\.png$/, '.actual.png'), Buffer.from(shot, 'base64'));
  assert.ok(share <= GOLDEN_SHARE, (share * 100).toFixed(2) + ' % of the pixels differ from the picture (this one saved as board-300.actual.png; SB_BLESS=1 takes it as the new picture)');
  await page.close();
});
