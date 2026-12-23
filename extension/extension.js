'use strict';
/**
 * Session Board: a sidebar view listing every live Claude Code session across all VS Code
 * windows, with status, title and context usage. Click opens the session in place when this
 * window owns it, otherwise the owning window is brought forward. Rows can be ended, and a
 * search box finds sessions by title or transcript content, live or past.
 *
 * The page (index.html) and data layer (core.cjs) are the same files the optional browser
 * front end uses; this file is the VS Code host for them.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vscode = require('vscode');
const core = require('./core.cjs');
const { createNotifier } = require('./notify.cjs');
const { createStepsService } = require('./steps-service.cjs');
const pdf = require('./pdf.cjs');

const VIEW_ID = 'sessionBoard.view';
const escapeAttr = core.escapeAttr;

/**
 * An allow list, not a deny list: a path clicked in the viewer comes from transcript text, not
 * from something the user typed, and a UNC form (plain, mixed-separator, an NT object path, or
 * either Windows device prefix) makes Windows contact a named host to authenticate just for the
 * stat call, which can leak the user's NTLM credentials. Enumerating the ways to spell a network
 * path keeps missing one (`\/host\share`, `/\host/share` and `\??\UNC\...` all slipped past an
 * earlier version of this check that matched only `\\`, `//` and `\\?\`/`\\.\`), so this instead
 * demands the shape a trusted local path has to have and refuses everything else.
 *
 * `resolved` must already be the fully resolved absolute path (home expansion and the session's
 * own working directory both applied); this only classifies that final string, normalised with
 * `path.win32.normalize` on Windows so every `/` becomes `\` before the shape check runs (a
 * mixed-separator UNC form is still a UNC form once its separators agree). On Windows the one
 * allowed shape is a drive letter root (`C:\...`); a rooted path with no drive (`\foo`), any
 * path starting with two separators in any mix, an NT object prefix (`\??\`), and the `\\?\` /
 * `\\.\` device prefixes are all refused by simply not matching that shape, not by naming each
 * of them. On other platforms the one allowed shape is a path starting with exactly one `/`.
 * Returns the `vscode.Uri.file(...)` built from the checked, normalised value, so the same Uri
 * the shape check approved is what every caller passes on to stat, revealFileInOS, the editor
 * and the preview, never a second parse of the original string; returns null when the path is
 * refused, including when the Uri's authority is not empty (a `file://host/...` spelling that
 * reached this far through some other route would carry a host there).
 */
function safeLocalFileUri(resolved) {
  const isWindows = process.platform === 'win32';
  const normalized = isWindows ? path.win32.normalize(String(resolved || '')) : String(resolved || '');
  const shapeOk = isWindows ? /^[A-Za-z]:\\(?!\\)/.test(normalized) : /^\/(?!\/)/.test(normalized);
  if (!shapeOk) return null;
  const uri = vscode.Uri.file(normalized);
  if (uri.authority) return null;   // defence in depth: a Uri that still carries a host is refused too
  return uri;
}

// the fields of a groups message that core reads (groups.cjs setGroups); type and seq are the message's own
const GROUP_FIELDS = ['op', 'id', 'name', 'order', 'folded', 'orders', 'assign', 'sessionId', 'group', 'lock'];
const POLL_VISIBLE_MS = 5000;
const POLL_HIDDEN_MS = 15000;
const USAGE_VISIBLE_MS = 5 * 60 * 1000;
const USAGE_HIDDEN_MS = 15 * 60 * 1000;

/*
 * Claude Code's session tabs: webview panels whose viewType names claudeVSCodePanel, labelled with
 * the session's title cut to 200 code points (a second tab with the same title is padded with
 * spaces). Claude Code has no command to close one, so Archive closes it through the tab API, and
 * only in the window it runs in: every window does that for its own tabs.
 */
const CLAUDE_TAB_TITLE_MAX = 200;
function claudeTabTitle(title) { return Array.from(String(title)).slice(0, CLAUDE_TAB_TITLE_MAX).join('').trimEnd(); }
function isClaudeTab(tab) { return Boolean(tab && tab.input && typeof tab.input.viewType === 'string' && tab.input.viewType.includes('claudeVSCodePanel')); }
/** Every row of a snapshot: running, ended, and archived and ended. */
function rowsIn(snap) {
  return snap ? [...(snap.sessions || []), ...(snap.ended || []), ...(snap.archivedEnded || [])] : [];
}
/** A row of a snapshot by id. */
function rowIn(snap, sessionId) {
  return rowsIn(snap).find((s) => s.sessionId === sessionId) || null;
}

/** A file name for an export, from a session title: without the characters a file name
    cannot hold on Windows, of a length a path can take, never empty. */
function exportFileName(name) {
  const clean = String(name || '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').replace(/^[ .]+|[ .]+$/g, '').slice(0, 80).trim();
  return clean || 'steps';
}

class BoardProvider {
  constructor(context, log) {
    this.context = context;
    this.log = log;
    this.view = null;
    this.last = null;
    this.timer = null;
    this.stopped = false;
    this.notifier = this.makeNotifier();
    this.inFlight = false;     // one snapshot at a time; a request during one queues one follow-up
    this.queued = false;
    this.seq = 0;
    this.searchAbort = null;   // AbortController of the latest search
    this.searchRequestId = null;
    this.accountError = null;  // the account probe failure last logged, so it is said once per change
    this.claudeArchiveError = null;   // same for the read of Claude Code's archive
    this.postedActive = null;  // the session the page was last told you are in; undefined: not known what it shows
    // This lifetime of the extension host: its name goes into every heartbeat and into the record of
    // every session that runs in this window, so the next lifetime can tell which cards to keep.
    this.run = crypto.randomUUID();
    this.keptTracker = core.createKeptTracker(this.run, process.pid);
    this.keptError = null;     // the tracker failure last logged
    this.stepsService = createStepsService({
      resolveTranscript: (sessionId) => core.transcriptOf(sessionId),
      sessionTitle: (sessionId) => this.stepsSessionTitle(sessionId),
      dataDir: core.DATA_DIR,
      rg: { probe: (appRoot) => core.rgProbe(appRoot), run: core.run, RG_BASE: core.RG_BASE, jsonEscaped: core.jsonEscaped },
      deliver: (sessionId, text, meta) => this.deliverToSession(sessionId, text, meta),
    });
    this.stepsPanels = new Map();   // sessionId -> panel, one per session
    this.recycles = new Map();      // sessionId -> request id, for the requests made from this window
    this.htmlToPdf = pdf.htmlToPdf;        // the printer of the PDF export, and the search for the
    this.findPdfBrowser = pdf.findBrowser; // browser it prints with; a test puts its own here
  }

  // -- webview ---------------------------------------------------------------------------

  resolveWebviewView(view) {
    this.view = view;
    view.webview.options = { enableScripts: true, localResourceRoots: [] };
    view.webview.html = this.html(view.webview);
    view.webview.onDidReceiveMessage((m) => this.onMessage(m));
    view.onDidChangeVisibility(() => this.schedule(0));
    view.onDidDispose(() => { this.view = null; });
    if (this.last) this.push();
    this.updateBadge();
    this.schedule(0);
  }

  html(webview) {
    let html = fs.readFileSync(path.join(this.context.extensionPath, 'index.html'), 'utf8');
    const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    let nonce = '';
    for (let i = 0; i < 32; i++) nonce += alphabet[Math.floor(Math.random() * alphabet.length)];
    const csp = '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; '
      + 'style-src ' + webview.cspSource + ' \'unsafe-inline\'; '
      + 'script-src \'nonce-' + nonce + '\';">';
    // a replacer FUNCTION, never a plain replacement string: String.replace expands $-patterns
    // ($&, $', $`, $1...) in a string argument, so anything built from outside data has to go
    // in through a function's return value, inserted literally, not as that second argument.
    html = html.replace('<meta charset="utf-8">', () => '<meta charset="utf-8">' + csp);
    html = html.replace('<script>', () => '<script nonce="' + nonce + '">');
    return html;
  }

  post(msg) {
    if (this.view) this.view.webview.postMessage(msg);
  }

  push() {
    if (!this.last) return;
    this.post({ type: 'snapshot', data: this.last });
    this.postActive();
  }

  /**
   * The session of the Claude Code tab you are in, for the page to highlight as Claude Code's
   * own list does: the active tab when it is Claude Code's, else the Claude Code tab you were
   * last in while it stays open. Matched by title among this window's sessions; none when two
   * sessions or two tabs share it.
   */
  activeSessionId() {
    const groups = vscode.window.tabGroups;
    if (!groups || !this.last) return null;
    const open = [];
    for (const g of groups.all || []) for (const t of g.tabs) if (isClaudeTab(t)) open.push(String(t.label).trimEnd());
    const tab = groups.activeTabGroup && groups.activeTabGroup.activeTab;
    if (isClaudeTab(tab)) this.activeTitle = String(tab.label).trimEnd();
    else if (this.activeTitle && !open.includes(this.activeTitle)) this.activeTitle = null;
    if (!this.activeTitle || open.filter((l) => l === this.activeTitle).length !== 1) return null;
    const rows = rowsIn(this.last).filter((r) => this.isMine(r) && r.title && claudeTabTitle(r.title) === this.activeTitle);
    return rows.length === 1 ? rows[0].sessionId : null;
  }

  /** Whether a row is a session of this window (a running one: by its process; an ended one: by the window that owns its folder). */
  isMine(row) {
    const here = this.last && this.last.thisWindowId;
    return Boolean(row && row.window) && (here != null ? row.window.id === here : Number(row.window.exthostPid) === process.pid);
  }

  /**
   * Whether this window may close the Claude Code tab of an archived session's row. A running
   * session's tab is only in its own window. An ended one's can be open in any window (its row
   * names the window that owns its folder, not the one holding its tab), so it is closed here.
   * Either way not when another session carries the same title: the one tab may be the other one's
   * (a session started in a terminal has no tab of its own). A running one counts in this window
   * only; an ended or archived one in any window, the archived ones the view leaves out included.
   * When those cannot be read, the tab stays. `memo` lets one poll read them once.
   */
  mayCloseTabOf(row, snap, memo) {
    if (!row || !row.title) return false;
    if (row.status !== 'ended' && row.live !== false && !this.isMine(row)) return false;
    const want = claudeTabTitle(row.title);
    const sameTitle = (r) => r.sessionId !== row.sessionId && r.title && claudeTabTitle(r.title) === want
      && (r.status === 'ended' || r.live === false || this.isMine(r));
    const s = snap || this.last;
    if (rowsIn(s).some(sameTitle)) return false;
    const m = memo || {};
    if (!('archived' in m)) {
      try { m.archived = core.claudeArchivedRows(new Set(((s && s.sessions) || []).map((r) => r.sessionId))); } catch (e) {
        m.archived = null;
        m.error = String((e && e.message) || e);
      }
    }
    if (!m.archived) {
      this.log.warn('archive ' + row.sessionId + ': the sessions archived in Claude Code could not be read, so its tab is left open' + (m.error ? ': ' + m.error : ''));
      return false;
    }
    return !m.archived.some(sameTitle);
  }

  /** Tell the page when the session you are in changes; a page starts with none, and one that asks for a snapshot is told again. */
  postActive() {
    let sessionId = null;
    try { sessionId = this.activeSessionId(); } catch (e) { this.log.warn('active tab: ' + String((e && e.message) || e)); }
    if (this.postedActive !== undefined && sessionId === this.postedActive) return;
    this.postedActive = sessionId;
    this.post({ type: 'activeSession', sessionId });
  }

  async onMessage(m) {
    if (!m || typeof m !== 'object') return;
    const sid = String(m.sessionId || '');
    try {
      // Every handler is awaited so a rejection lands in the catch below instead of escaping.
      switch (m.type) {
        case 'refresh': this.postedActive = undefined; return await this.refresh();   // a page that asks has just loaded or failed a change: tell it the next answer, whatever it is
        case 'open': if (core.UUID_RE.test(sid)) return await this.openSession(sid); return;
        case 'copy': if (core.UUID_RE.test(sid)) return await this.copyResume(sid); return;   // a click that cannot open the session
        case 'copyText': return await this.copyText(m.text);
        case 'end': if (core.UUID_RE.test(sid)) return await this.endSession(sid, Boolean(m.force), Boolean(m.archive)); return;
        case 'unarchive': if (core.UUID_RE.test(sid)) return await this.unarchive(sid); return;
        case 'search': return await this.search(String(m.query || ''), Boolean(m.content), String(m.requestId || ''));
        case 'cancelSearch': return this.cancelSearch();
        case 'openPast': if (core.UUID_RE.test(sid)) return await this.openPast(sid, String(m.path || ''), String(m.cwd || '')); return;
        case 'seen': if (core.UUID_RE.test(sid)) this.markSeen(sid); return;
        case 'mute': if (core.UUID_RE.test(sid)) return this.setMuted(sid, true); return;
        case 'unmute': if (core.UUID_RE.test(sid)) return this.setMuted(sid, false); return;
        case 'locks': return this.setLocks(m);
        case 'groups': return this.setGroups(m);
        case 'showMode': return this.setShowMode(m.show);
        case 'archivePast': if (core.UUID_RE.test(sid)) return await this.archivePast(sid); return;
        case 'retitle': if (core.UUID_RE.test(sid)) return await this.retitle(sid); return;
        case 'refreshUsage': return await this.refreshUsage(String(m.requestId || ''));
        case 'steps': if (core.UUID_RE.test(sid)) return await this.openSteps(sid); return;
        case 'recycle': if (core.UUID_RE.test(sid)) return await this.recycle(sid); return;
        default: return;
      }
    } catch (e) {
      this.log.error('message ' + m.type + ' failed: ' + String((e && e.message) || e));
    }
  }

  /** The resume command, where a click cannot open the session; a transcript the board stowed is brought back first, or nothing is copied. */
  async copyResume(sid) {
    if (core.stowedTranscripts(sid).length) {
      try {
        const r = await core.unarchiveSession(sid);
        this.log.info('unarchive ' + sid + ' (copy)' + (r && r.restoredTo ? ': ' + r.restoredTo : ''));
      } catch (e) {
        const message = String((e && e.message) || e);
        this.log.warn('unarchive ' + sid + ' (copy) failed: ' + message);
        vscode.window.showWarningMessage('Could not bring the transcript back, so the resume command was not copied: ' + message);
        return;
      }
    }
    await vscode.env.clipboard.writeText('claude --resume ' + sid);
    vscode.window.setStatusBarMessage('Copied: claude --resume ' + sid, 3000);
  }

  /** A value from a row's details line (the id, the transcript path) onto the clipboard. */
  async copyText(text) {
    if (typeof text !== 'string' || !text) return;
    await vscode.env.clipboard.writeText(text.slice(0, 4096));
    vscode.window.setStatusBarMessage('Copied: ' + (text.length > 60 ? text.slice(0, 59) + '…' : text), 3000);
  }

  // -- usage limits ----------------------------------------------------------------------

  /** Put the freshest usage state into the last snapshot and push it (never resend a stale one). */
  mergeUsage() {
    if (!this.last) return;
    this.last.usage = core.usageState();
    this.noteAccountError(this.last.usage);
    this.push();
  }

  /** An account probe failure (a CLI without `auth status`, a timeout) is logged when it appears or changes. */
  noteAccountError(u) {
    const err = (u && u.accountError) || null;
    if (err === this.accountError) return;
    this.accountError = err;
    if (err) this.log.warn('account probe: ' + err);
  }

  /** A failed read of Claude Code's archive (its state database busy, corrupt, or no node:sqlite) is logged when it appears or changes. */
  noteClaudeArchiveError(snap) {
    const err = (snap && snap.claudeArchiveError) || null;
    if (err === this.claudeArchiveError) return;
    this.claudeArchiveError = err;
    if (err) this.log.warn("Claude Code's archive could not be read; its archived sessions are not put away: " + err);
  }

  /**
   * Forced probe from ↻ or the command; the 15 s throttle in core still applies. The page
   * matches the `usageResult` reply to its click by `requestId` (the command passes none) and
   * ends the button's busy state on it, so the reply is posted on every outcome, after the
   * merged snapshot when one exists and even before the first snapshot.
   */
  async refreshUsage(requestId) {
    const id = requestId || '';
    try {
      const u = await core.fetchUsage();
      this.mergeUsage();
      if (u && u.throttled) vscode.window.setStatusBarMessage('Session Board: usage limits were refreshed a moment ago.', 3000);
      else if (u && u.error) this.log.warn('usage probe: ' + u.error);
      else {
        const tags = [u && u.subscriptionType, u && u.account && u.account.email].filter(Boolean);
        this.log.info('usage probe ok' + (tags.length ? ' (' + tags.join(', ') + ')' : ''));
      }
      this.post({ type: 'usageResult', requestId: id, throttled: Boolean(u && u.throttled), error: (u && u.error) || null });
    } catch (e) {
      const message = String((e && e.message) || e);
      this.log.error('usage refresh failed: ' + message);
      this.post({ type: 'usageResult', requestId: id, throttled: false, error: message });
    }
  }

  // -- polling ---------------------------------------------------------------------------

  schedule(delayMs) {
    if (this.stopped) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.refresh(), delayMs);
  }

  async refresh() {
    clearTimeout(this.timer);
    if (this.inFlight) { this.queued = true; return; }
    this.inFlight = true;
    const mySeq = ++this.seq;
    this.beat();
    try {
      // Claude Code lists programmatic sessions (claude -p, SDK runs) only with a process wrapper set; the board follows.
      const snap = await core.snapshot({ includeProgrammatic: Boolean(vscode.workspace.getConfiguration('claudeCode').get('claudeProcessWrapper')) });
      if (mySeq === this.seq) {          // an older result never overwrites a newer one
        snap.thisWindowId = core.windowIdForExthost(process.pid) || null;   // the page lists this window's section first
        const prev = this.last;
        this.last = snap;
        this.logClaudeCommand();
        this.closeTabsOfNewlyArchived(prev, snap);
        this.noteClaudeArchiveError(snap);
        this.push();
        this.updateBadge();
        this.notifier.observe(snap.sessions);
        this.keepCards(snap);
        this.followRecycles(snap).catch((e) => this.log.error('recycle: ' + String((e && e.message) || e)));   // not awaited: a hand-over to another window takes seconds
      }
    } catch (e) {
      this.log.error('poll failed: ' + String((e && e.message) || e));
    } finally {
      this.inFlight = false;
    }
    const visible = Boolean(this.view && this.view.visible);
    // Usage limits refresh on their own clock and never hold the session list back.
    const pending = core.refreshUsageIfStale(visible ? USAGE_VISIBLE_MS : USAGE_HIDDEN_MS);
    if (pending) {
      pending.then((u) => {
        this.mergeUsage();
        if (u && u.error) this.log.warn('usage probe: ' + u.error);
      }, (e) => this.log.warn('usage probe failed: ' + String((e && e.message) || e)));
    }
    if (this.queued) { this.queued = false; this.schedule(200); } else this.schedule(visible ? POLL_VISIBLE_MS : POLL_HIDDEN_MS);
  }

  updateBadge() {
    if (!this.view || !this.last) return;
    const waiting = this.last.sessions.filter((s) => s.status === 'waiting' && !s.muted).length;   // a muted session counts nowhere
    this.view.badge = waiting
      ? { value: waiting, tooltip: waiting + ' Claude Code session' + (waiting === 1 ? '' : 's') + ' need input' }
      : undefined;
  }

  /** The window's first workspace folder, or null: the folder its ended sessions and its kept cards belong to. */
  rootFolder() {
    const folders = vscode.workspace.workspaceFolders;
    return (folders && folders[0] && folders[0].uri.fsPath) || null;
  }

  /** This window's heartbeat, with whether it has the OS focus (the other boards leave a notification to a focused window). */
  beat() {
    const ext = this.context.extension;
    core.writeHeartbeat(process.pid, (ext && ext.id) || core.EXTENSION_ID, vscode.workspace.name || null, Boolean(vscode.window.state.focused),
      (ext && ext.packageJSON && ext.packageJSON.version) || null, this.rootFolder(), this.run);
  }

  /**
   * Remember which sessions run in this window, so their cards stay on the board after a restart
   * (core: createKeptTracker). Rows from the cache after a failed poll say nothing about what runs,
   * and a provider that has stopped is going down with its sessions: neither is handed over. A
   * failure never costs a poll; it is logged when it appears or changes.
   */
  keepCards(snap) {
    if (this.stopped || !snap || snap.stale) return;
    let err = null;
    try { this.keptTracker.observe(snap.sessions, this.rootFolder()); } catch (e) { err = String((e && e.message) || e); }
    if (err === this.keptError) return;
    this.keptError = err;
    if (err) this.log.warn('the cards of this window could not be remembered for the next restart: ' + err);
  }

  /**
   * Waiting and done notifications (notify.cjs decides which and where): a toast in this window
   * when it is focused, a Windows notification from one window when none is.
   */
  makeNotifier() {
    const settings = () => {
      const c = vscode.workspace.getConfiguration('sessionBoard');
      return { notifyOnDone: c.get('notifyOnDone', true), systemNotifications: c.get('systemNotifications', true) };
    };
    return createNotifier({
      isFocused: () => Boolean(vscode.window.state.focused),
      focusedPeerAt: () => core.focusedPeerAt(process.pid),
      claim: (id, kind, at) => core.claimNotice(id, kind, at),
      release: (id, kind, at) => core.releaseNotice(id, kind, at),
      launchFor: (row) => core.openUriForPid(row.sessionId, row.pid),
      showSystemToast: (items) => core.showSystemToast(items),
      systemAvailable: core.IS_WINDOWS,
      settings,
      showVsToast: (ev) => {
        const show = ev.kind === 'done' ? vscode.window.showInformationMessage : vscode.window.showWarningMessage;
        show(ev.text, 'Open').then((choice) => { if (choice === 'Open') this.openSession(ev.row.sessionId); });
      },
      reportFailure: (message) => vscode.window.showWarningMessage('Session Board: Windows notifications are unavailable (' + message + '). Toasts still show in a focused VS Code window.'),
      log: { info: (m) => this.log.info(m), warn: (m) => this.log.warn(m) },
    });
  }

  sessionRow(sessionId) {
    const live = ((this.last && this.last.sessions) || []).find((s) => s.sessionId === sessionId);
    if (live) return live;
    return ((this.last && this.last.ended) || []).find((s) => s.sessionId === sessionId) || null;
  }

  /** A session's title for the Steps panel and tab: the row's title when the session is live or
      ended (both carry Claude Code's own name), else read straight from its transcript (a
      session the board has not snapshotted yet, right after a reload). Never the 8-hex-id
      fallback here; that is the page's own last resort when this returns null too. */
  stepsSessionTitle(sessionId) {
    const row = this.sessionRow(sessionId);
    if (row && (row.title || row.name)) return row.title || row.name;
    const file = core.transcriptOf(sessionId);
    if (!file) return null;
    const facts = core.transcriptFacts(sessionId, file);
    return facts.customTitle || facts.title || null;
  }

  // -- opening ---------------------------------------------------------------------------

  /**
   * Open a session that lives in this window the way the user has Claude Code configured.
   * `claude-vscode.editor.open` honours claudeCode.preferredLocation only when its sixth
   * argument marks the call as programmatic; called bare it opens an editor tab and rewrites
   * the preference to "panel". `primaryEditor.open` is the fallback (always an editor tab).
   *
   * `prompt`, when given, is passed as the command's own second argument (the Steps
   * viewer's "Send to session" hand-over). The call without a prompt keeps its exact six
   * arguments unchanged (a regression the host suite pins), since `undefined` and an omitted
   * argument are the same thing to `executeCommand` either way, but writing it out keeps that
   * guarantee visible in the source rather than resting on an engine detail.
   *
   * Returns true when `editor.open` ran, false when nothing could open the session, and
   * 'without-prompt' when a prompt was given but only the fallback worked: that command takes no
   * prompt, so the session is open and the text is not in its chat box.
   */
  async revealHere(sessionId, prompt) {
    const honour = { programmatic: 'honor-preferred-location' };
    try {
      if (prompt === undefined) {
        await vscode.commands.executeCommand('claude-vscode.editor.open', sessionId, undefined, undefined, undefined, undefined, honour);
      } else {
        await vscode.commands.executeCommand('claude-vscode.editor.open', sessionId, prompt, undefined, undefined, undefined, honour);
      }
      this.log.info('revealed ' + sessionId + ' via claude-vscode.editor.open');
      return true;
    } catch (e) {
      this.log.warn('claude-vscode.editor.open failed: ' + String((e && e.message) || e));
    }
    try {
      await vscode.commands.executeCommand('claude-vscode.primaryEditor.open', sessionId);
      this.log.info('revealed ' + sessionId + ' via claude-vscode.primaryEditor.open');
      return prompt === undefined ? true : 'without-prompt';
    } catch (e) {
      this.log.warn('claude-vscode.primaryEditor.open failed: ' + String((e && e.message) || e));
      return false;
    }
  }

  // -- send to session (the steps-service "deliver" hand-over) ---------------------------

  /**
   * The Claude Code extension version from which `claude-vscode.editor.open`'s prompt argument
   * is known to fill the chat box (read from the 2.1.322 webview code): below it, or when the extension is
   * missing altogether, hand-over is never attempted and the text goes to the clipboard plus
   * the existing open instead.
   */
  static get STEER_MIN_CLAUDE_VERSION() { return '2.1.322'; }

  /** Which Claude Code answers for this board, in the log. */
  logClaudeCommand() {
    const command = core.claudeCommand();
    if (command === this.loggedCommand) return;
    this.loggedCommand = command;
    this.log.info(command === 'claude'
      ? 'running claude from PATH: the Claude Code extension has no binary, or it did not answer'
      : 'running the Claude Code extension\'s claude: ' + command);
  }

  /** Whether this window's own Claude Code extension is new enough for prompt hand-over. */
  claudeHandOverOk() {
    const ext = vscode.extensions.getExtension('anthropic.claude-code');
    const version = ext && ext.packageJSON && ext.packageJSON.version;
    return Boolean(version) && core.versionAtLeast(version, BoardProvider.STEER_MIN_CLAUDE_VERSION);
  }

  /** A stowed transcript is restored first, the way copyResume does, before anything else about
   *  the session (its window, whether it is running) is decided from it. */
  async restoreStowedForDeliver(sessionId) {
    if (!core.stowedTranscripts(sessionId).length) return;
    try {
      const r = await core.unarchiveSession(sessionId);
      this.log.info('unarchive ' + sessionId + ' (send to session)' + (r && r.restoredTo ? ': ' + r.restoredTo : ''));
    } catch (e) {
      this.log.warn('unarchive ' + sessionId + ' (send to session) failed: ' + String((e && e.message) || e));
    }
  }

  /**
   * The steps service's `deliver(sessionId, text, meta)`: the text always lands on the clipboard; whether it
   * also reaches the session's own chat box depends on where the session runs and whether this
   * window's Claude Code is new enough (filling the box cannot be
   * guaranteed on an older or missing extension). Returns { ok, message } where message is
   * exactly the line steps.html shows under the note.
   *   - a terminal or background session (no VS Code window at all): clipboard only.
   *   - owned by this window: hand-over here when claudeHandOverOk(), else clipboard only.
   *   - owned by another window: a one-shot claim plus the board's own /steer route, when that
   *     window runs a board 0.12.0 or newer; otherwise clipboard only (that window's Claude
   *     Code version cannot be known from here, so the fallback is the same as "unknown").
   *   - not running: resumed by the same call (revealHere / the /steer hand-over both resume a
   *     session that is not alive, the way Claude Code's own editor.open already does).
   * `ok: true` only when the text reached a chat box, not merely the clipboard: noteSend/
   * notesSendAll record a "sent" mark on that signal, and clipboard-only is not a sent note.
   */
  async deliverToSession(sessionId, text, meta) {
    await this.restoreStowedForDeliver(sessionId);
    await vscode.env.clipboard.writeText(text);
    const clipboardOnly = (message) => ({ ok: false, message: message || 'On the clipboard. Paste it into the session.' });

    const row = this.sessionRow(sessionId);
    if (!row || !row.window) {
      this.log.info('send to session ' + sessionId + ' (' + (meta && meta.kind) + '): no VS Code window, clipboard only');
      return clipboardOnly();
    }
    // A running session is placed by its process. An ended one has no process; its row carries
    // the window whose folder holds it, and opening it there resumes it.
    const pid = Number(row.pid);
    const running = Number.isInteger(pid) && pid > 0;
    const owner = running ? await core.exthostForPid(pid) : (Number(row.window.exthostPid) || null);
    if (owner === process.pid) {
      if (!this.claudeHandOverOk()) {
        this.log.info('send to session ' + sessionId + ': this window\'s Claude Code is below ' + BoardProvider.STEER_MIN_CLAUDE_VERSION + ', clipboard only');
        return clipboardOnly();
      }
      const revealed = await this.revealHere(sessionId, text);
      if (revealed === 'without-prompt') {
        this.log.info('send to session ' + sessionId + ': opened by the fallback, which takes no text; clipboard only');
        return clipboardOnly('The session is open, but the note could not be put into its chat box. It is on the clipboard: paste it there.');
      }
      if (!revealed) return clipboardOnly();
      this.log.info('send to session ' + sessionId + ' (' + (meta && meta.kind) + '): delivered in this window');
      return { ok: true, message: 'In the chat box and on the clipboard.' };
    }
    const win = running ? await core.windowForPid(pid) : { windowId: row.window.id, exthostPid: Number(row.window.exthostPid) || null };
    if (!win || !win.exthostPid) return clipboardOnly();
    const board = core.boardAlive(win.exthostPid);
    if (!board || !core.versionAtLeast(core.boardVersion(win.exthostPid), '0.12.0')) {
      this.log.info('send to session ' + sessionId + ': owning window has no current board, clipboard only');
      return clipboardOnly();
    }
    const claimId = core.writeSteerClaim(text);
    try {
      await core.steerToWindow(sessionId, win.windowId, board, claimId);
    } catch (e) {
      this.log.warn('send to session ' + sessionId + ' failed to reach window ' + win.windowId + ': ' + String((e && e.message) || e));
      return clipboardOnly();
    }
    // The URI was opened; whether the text reached a chat box is for the window that took the
    // claim to say (its Claude Code may be too old, or its open may have failed).
    const ack = await core.waitSteerAck(claimId);
    if (ack && ack.ok) {
      this.log.info('send to session ' + sessionId + ' (' + (meta && meta.kind) + '): window ' + win.windowId + ' confirmed');
      return { ok: true, message: 'In the chat box and on the clipboard.' };
    }
    if (ack) {
      this.log.info('send to session ' + sessionId + ': window ' + win.windowId + ' could not fill its chat box, clipboard only');
      return clipboardOnly('The session\'s window could not put the note into its chat box. It is on the clipboard: paste it there.');
    }
    this.log.warn('send to session ' + sessionId + ': window ' + win.windowId + ' did not confirm');
    return clipboardOnly('Handed to the session\'s window, which did not confirm. The note is on the clipboard as well.');
  }

  /**
   * The owning side of a /steer hand-over: takeSteerClaim both reads and deletes the claim in
   * one step, so a replayed or logged URI finds nothing the second time, and the text never
   * comes from anywhere but that claim (never the URL's own query string). A malformed id, a
   * missing claim or one past its 30-second window all simply do nothing, same as an /open on a
   * session this window no longer has.
   */
  async handleSteerUri(uri) {
    const params = new URLSearchParams(uri.query);
    const sessionId = params.get('session') || '';
    const claimId = params.get('note') || '';
    if (!core.UUID_RE.test(sessionId)) return;
    const text = core.takeSteerClaim(claimId);
    if (text === null) { this.log.warn('steer ' + sessionId + ': no fresh claim for this URI'); return; }
    await this.restoreStowedForDeliver(sessionId);
    // the sender waits for this answer before it calls its note sent
    let delivered = false;
    if (!this.claudeHandOverOk()) {
      this.log.warn('steer ' + sessionId + ': this window\'s Claude Code is below ' + BoardProvider.STEER_MIN_CLAUDE_VERSION);
    } else {
      const revealed = await this.revealHere(sessionId, text);
      delivered = revealed === true;
      if (!delivered) this.log.warn('steer ' + sessionId + (revealed ? ': opened by the fallback, which takes no text' : ': could not reveal the session in this window'));
    }
    core.writeSteerAck(claimId, delivered);
  }

  /** vscode://<this extension id>/open?session=<id>, routed here by windowId. */
  async handleUri(uri) {
    this.log.info('uri ' + uri.toString(true));
    if (uri.path === '/rename') {
      const id = new URLSearchParams(uri.query).get('session') || '';
      if (core.UUID_RE.test(id)) await this.openClaudeRename(id);
      return;
    }
    if (uri.path === '/steer') { await this.handleSteerUri(uri); return; }
    if (uri.path !== '/open') return;
    const sessionId = new URLSearchParams(uri.query).get('session') || '';
    if (!core.UUID_RE.test(sessionId)) return;
    this.markSeen(sessionId);                 // a click on a Windows notification counts as opening it
    if (!(await this.revealHere(sessionId))) {
      vscode.window.showWarningMessage('Claude Code is not active in this window, so the session could not be opened here.');
    }
  }

  async openSession(sessionId) {
    const row = this.sessionRow(sessionId);
    if (!row) return;
    if (!core.pidAlive(row.pid)) {
      this.log.info('open ' + sessionId + ': process gone');
      vscode.window.showInformationMessage('That session has ended. Copied: claude --resume ' + sessionId);
      await vscode.env.clipboard.writeText('claude --resume ' + sessionId);
      this.schedule(0);
      return;
    }
    this.markSeen(sessionId);                 // opening from the board is "seen", whatever the jump does next
    const owner = await core.exthostForPid(Number(row.pid));
    if (owner === process.pid) {
      this.log.info('open ' + sessionId + ': owned by this window');
      if (await this.revealHere(sessionId)) return;
    }
    const win = await core.windowForPid(Number(row.pid));
    if (!win) {
      this.log.info('open ' + sessionId + ': no VS Code window found, copying resume command');
      await this.copyResume(sessionId);
      vscode.window.showInformationMessage('No VS Code window owns this session. Copied: claude --resume ' + sessionId);
      return;
    }
    const viaBoard = core.boardAlive(win.exthostPid);
    this.log.info('open ' + sessionId + ': window ' + win.windowId + (viaBoard ? ' via ' + viaBoard : ' via anthropic.claude-code'));
    try {
      await core.focusSession(sessionId, win.windowId, { viaBoard });
    } catch (e) {
      this.log.error('focus failed: ' + String((e && e.message) || e));
      vscode.window.showErrorMessage('Could not open the session: ' + String((e && e.message) || e));
    }
  }

  /**
   * A past session: resumed in the open window that holds its newest transcript, this one or
   * another. With no such window its start folder decides: resumed here when the folder is open
   * here, else handed over as a resume command.
   * A transcript the board stowed (or a board marker) is brought back first, and the path is
   * resolved by id afterwards: the page may still hold the stowed path.
   */
  async openPast(sessionId, transcriptPath, cwd) {
    let restoredTo = null;
    if (core.stowedTranscripts(sessionId).length || core.readArchived().has(sessionId)) {
      try {
        const r = await core.unarchiveSession(sessionId);
        restoredTo = (r && r.restoredTo) || null;
        this.log.info('unarchive ' + sessionId + ' (open)' + (restoredTo ? ': ' + restoredTo : ''));
      } catch (e) {
        const message = String((e && e.message) || e);
        this.log.warn('unarchive ' + sessionId + ' (open) failed: ' + message);
        this.post({ type: 'openResult', sessionId, ok: false, message });
        return;
      }
    }
    const resolved = core.liveTranscripts(sessionId)[0] || transcriptPath;
    if (resolved && !fs.existsSync(resolved)) {
      this.post({ type: 'openResult', sessionId, ok: false, message: 'transcript no longer exists', restoredTo });
      return;
    }
    const liveRow = this.sessionRow(sessionId);
    if (liveRow && core.pidAlive(liveRow.pid)) return this.openSession(sessionId);

    const folders = (vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath);
    const win = core.windowForTranscript(sessionId, process.pid);
    const here = win ? win.exthostPid === process.pid : cwd && folders.some((f) => core.isInside(cwd, f));
    if (here) {
      this.log.info('openPast ' + sessionId + ': resuming in this window');
      if (await this.revealHere(sessionId)) { this.post({ type: 'openResult', sessionId, ok: true, restoredTo }); return; }
    } else if (win) {
      const viaBoard = core.boardAlive(win.exthostPid);
      this.log.info('openPast ' + sessionId + ': window ' + win.windowId + (viaBoard ? ' via ' + viaBoard : ' via anthropic.claude-code'));
      try {
        await core.focusSession(sessionId, win.windowId, { viaBoard });
        this.post({ type: 'openResult', sessionId, ok: true, restoredTo });
        return;
      } catch (e) {
        this.log.error('openPast ' + sessionId + ': window ' + win.windowId + ' not reached: ' + String((e && e.message) || e));
        await this.copyResume(sessionId);
        this.post({ type: 'openResult', sessionId, ok: false, message: 'copied resume command', restoredTo });
        vscode.window.showWarningMessage('Could not reach the window that lists this session. Copied: claude --resume ' + sessionId);
        return;
      }
    } else this.log.info('openPast ' + sessionId + ': no open window holds it, copying resume command');
    await this.copyResume(sessionId);
    this.post({ type: 'openResult', sessionId, ok: false, message: 'copied resume command', restoredTo });
    const folderExists = cwd && fs.existsSync(cwd);
    const choice = await vscode.window.showInformationMessage(
      'Session ' + sessionId.slice(0, 8) + ' belongs to ' + (cwd || 'an unknown folder') + '. Copied "claude --resume ' + sessionId
      + '". Opening the folder in a new window is step one; resume the session there with the board or the picker.',
      ...(folderExists ? ['Open folder in new window'] : []));
    if (choice === 'Open folder in new window') {
      await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(cwd), { forceNewWindow: true });
    }
  }

  // -- steps panel -------------------------------------------------------------------------

  /**
   * "Steps" on a row: one webview panel per session (asking again reveals it), titled
   * "Steps: <title>", wired so page messages reach stepsService.handle and service pushes
   * (follow, indexing progress) reach the panel. Everything the service holds for this
   * session (its index, its follow timer) is released once the panel is disposed and no
   * other subscriber is left. The panel opens as one more tab in the editor group in use,
   * where the chat tab is; it does not split the editor area (a tab can be dragged to the
   * side when both are wanted at once).
   */
  async openSteps(sessionId) {
    const existing = this.stepsPanels.get(sessionId);
    if (existing) { existing.reveal(); return; }
    const title = this.stepsSessionTitle(sessionId) || sessionId.slice(0, 8);
    const panel = vscode.window.createWebviewPanel(
      'sessionBoard.steps', 'Steps: ' + title, vscode.ViewColumn.Active,
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [] },
    );
    this.stepsPanels.set(sessionId, panel);
    panel.webview.html = this.stepsHtml(panel.webview, sessionId);
    const unsubscribe = this.stepsService.subscribe(sessionId, (msg) => {
      try { panel.webview.postMessage(msg); } catch (_) { /* panel gone */ }
    });
    panel.webview.onDidReceiveMessage(async (msg) => {
      if (!msg || typeof msg !== 'object') return;
      let reply;
      try {
        if (msg.type === 'openLink') reply = await this.openStepsLink(sessionId, msg.kind, String(msg.target || ''));
        else if (msg.type === 'openText') reply = await this.openStepsFullText(sessionId, msg);
        else if (msg.type === 'exportSave') reply = await this.saveStepsExport(msg);
        else reply = await this.stepsService.handle(Object.assign({}, msg, { sessionId }));
      } catch (e) {
        // A request that failed is answered too. The page waits for the reply to each request
        // and has nothing else to go by: without one, what it asked for stays "on its way".
        reply = { type: String(msg.type || 'unknown') + 'Result', ok: false, message: String((e && e.message) || e) };
      }
      // the page matches a reply to its request by this id and by nothing else
      if (reply && msg.requestId !== undefined && reply.requestId === undefined) reply = Object.assign({}, reply, { requestId: msg.requestId });
      try { panel.webview.postMessage(reply); } catch (_) { /* panel gone */ }
    });
    panel.onDidDispose(() => {
      unsubscribe();
      this.stepsPanels.delete(sessionId);
      this.stepsService.handle({ type: 'close', sessionId }).catch(() => { /* best effort */ });
    });
  }

  /** Until extension/steps.html exists, a one-line placeholder loads in its place, through the
   *  same CSP and nonce approach as the board page; the session id rides in its own meta tag,
   *  the way index.html's board-token does, since the panel's postMessage channel carries only
   *  the host's own replies, never an initial value the page can read before its first send. */
  stepsHtml(webview, sessionId) {
    const stepsHtmlPath = path.join(this.context.extensionPath, 'steps.html');
    let html;
    try {
      html = fs.readFileSync(stepsHtmlPath, 'utf8');
    } catch (_) {
      html = '<!DOCTYPE html><html><head><meta charset="utf-8"></head>'
        + '<body style="font-family: sans-serif; padding: 2em;">Steps viewer coming soon.</body></html>';
    }
    const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    let nonce = '';
    for (let i = 0; i < 32; i++) nonce += alphabet[Math.floor(Math.random() * alphabet.length)];
    const csp = '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; '
      + 'style-src ' + webview.cspSource + ' \'unsafe-inline\'; '
      + 'script-src \'nonce-' + nonce + '\';">';
    // sessionId is the board's own session id (already checked against core.UUID_RE before
    // openSteps is ever called), but it is escaped and inserted through a replacer function
    // all the same: a session id is still a value from outside this function's own control,
    // and a plain replacement string would expand any $-pattern it happened to carry.
    const sessionMeta = '<meta name="steps-session" content="' + escapeAttr(sessionId) + '">';
    const headMeta = '<meta charset="utf-8">' + csp + sessionMeta;
    html = html.replace('<meta charset="utf-8">', () => headMeta);
    html = html.replace('<script>', () => '<script nonce="' + nonce + '">');
    return html;
  }

  /**
   * A link clicked in the Steps viewer. `kind: 'url'` opens only http and https with
   * openExternal; anything else is refused rather than handed to the OS. `kind: 'path'` is
   * resolved (absolute as given, `~` against the home directory, relative against the
   * session's own working directory from the board's last snapshot when one is known), checked
   * by `safeLocalFileUri` and, once that passes, `stat`-ed through the one `Uri` the check
   * built: a folder is revealed in the OS file explorer, a file opens in an editor tab (a `.md`
   * file with the Markdown preview instead), and a trailing `:line` or `#Lline` moves the
   * cursor there. A path that does not exist, or that resolves outside anything the stat call
   * can read, answers with a plain message the page shows; nothing here ever executes a file or
   * passes a path to openExternal.
   *
   * A path is untrusted transcript text, not something the user typed, so it is resolved and
   * shape-checked before anything touches it: `safeLocalFileUri` only allows a path rooted at a
   * drive letter (Windows) or a single leading separator (elsewhere), which rules out every
   * network form (UNC, mixed separators, an NT object path, either device prefix, or a value
   * carrying its own URI scheme) by construction rather than by naming each one. Stat-ing a
   * network path makes Windows contact the named host to authenticate, which can leak the
   * user's NTLM credentials just because some text in a transcript looked like a path, so a
   * refused path is never passed to `stat` at all. A path outside the session's own working
   * directory, the open workspace folders and the home directory still opens, but only after
   * asking once, since it is still a local path a legitimate link could reasonably point
   * outside those (a `cd`'d-to build folder, say); only the network case has no way to proceed.
   */
  async openStepsLink(sessionId, kind, target) {
    if (kind === 'url') {
      if (!/^https?:\/\//i.test(target)) return { type: 'openLinkResult', ok: false, message: 'that link is not web or not openable here' };
      try { await vscode.env.openExternal(vscode.Uri.parse(target)); return { type: 'openLinkResult', ok: true }; }
      catch (e) { return { type: 'openLinkResult', ok: false, message: String((e && e.message) || e) }; }
    }
    if (kind !== 'path') return { type: 'openLinkResult', ok: false, message: 'unknown link kind' };
    const m = /^(.*?)(?::(\d+)|#L(\d+))$/.exec(target);
    const rawPath = m ? m[1] : target;
    const line = m ? Number(m[2] || m[3]) : null;
    // A value carrying its own URI scheme (file://host/..., or any other scheme://...) is
    // refused on the raw text, before resolveStepsPath gets a chance to fold it into a
    // relative path fragment under some trusted base, where it would read as harmless (nested
    // under the session's own working directory, say) even though the author meant it as an
    // absolute reference to somewhere else entirely; the resolved form is checked again below
    // regardless, since a relative path or one with `..` segments must not reach a network
    // path either.
    // At least two characters before the "://": a single letter there is a Windows drive
    // (`C://dir` is `C:/dir` with a doubled separator, still a plain local path), never a URI
    // scheme in practice, so requiring two characters tells the two apart without a drive
    // letter list of its own.
    if (/^[A-Za-z][A-Za-z0-9+.-]{1,}:\/\//.test(rawPath)) return this.refuseNetworkPath(rawPath);
    const resolved = this.resolveStepsPath(sessionId, rawPath);
    const uri = safeLocalFileUri(resolved);
    if (!uri) return this.refuseNetworkPath(resolved);
    if (!this.isStepsPathTrusted(sessionId, uri.fsPath)) {
      const choice = await vscode.window.showWarningMessage('Open ' + uri.fsPath + '?', { modal: true }, 'Open');
      if (choice !== 'Open') return { type: 'openLinkResult', ok: false, message: 'cancelled' };
    }
    let stat;
    try { stat = await vscode.workspace.fs.stat(uri); }
    catch (_) { return { type: 'openLinkResult', ok: false, message: 'that path does not exist: ' + uri.fsPath }; }
    try {
      if (stat.type === vscode.FileType.Directory) {
        await vscode.commands.executeCommand('revealFileInOS', uri);
        return { type: 'openLinkResult', ok: true };
      }
      if (/\.md$/i.test(uri.fsPath)) {
        await vscode.commands.executeCommand('markdown.showPreview', uri);
        return { type: 'openLinkResult', ok: true };
      }
      const doc = await vscode.workspace.openTextDocument(uri);
      const editor = await vscode.window.showTextDocument(doc);
      if (line && editor && editor.selection !== undefined) {
        // best-effort cursor placement; a fake editor in a test has no selection API to call.
        const pos = new vscode.Position(Math.max(0, line - 1), 0);
        editor.selection = new vscode.Selection(pos, pos);
        if (editor.revealRange) editor.revealRange(new vscode.Range(pos, pos));
      }
      return { type: 'openLinkResult', ok: true };
    } catch (e) {
      return { type: 'openLinkResult', ok: false, message: String((e && e.message) || e) };
    }
  }

  /** A network path is refused outright, never stat-ed or opened; the page copies it instead. */
  async refuseNetworkPath(p) {
    await vscode.env.clipboard.writeText(p);
    return { type: 'openLinkResult', ok: false, message: 'Network paths are not opened from here. The path is on the clipboard.' };
  }

  /** True when `resolved` sits inside the session's own working directory, an open workspace
   *  folder, or the home directory: the roots a link can open without asking first. */
  isStepsPathTrusted(sessionId, resolved) {
    const row = this.sessionRow(sessionId);
    const roots = [];
    if (row && row.cwd) roots.push(row.cwd);
    for (const f of vscode.workspace.workspaceFolders || []) if (f && f.uri && f.uri.fsPath) roots.push(f.uri.fsPath);
    roots.push(require('os').homedir());
    return roots.some((root) => core.isInside(resolved, root) || path.resolve(resolved) === path.resolve(root));
  }

  /** Absolute as given, `~` against the home directory, else relative against the session's
   *  own working directory from the board's last snapshot (when known; otherwise unresolved,
   *  which the later stat call then simply fails on). */
  resolveStepsPath(sessionId, rawPath) {
    if (path.isAbsolute(rawPath)) return rawPath;
    if (rawPath === '~' || rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
      return path.join(require('os').homedir(), rawPath.slice(1));
    }
    const row = this.sessionRow(sessionId);
    const base = row && row.cwd ? row.cwd : null;
    return base ? path.resolve(base, rawPath) : rawPath;
  }

  /** "Open full text" from the Steps page. The page names the step: its own copy of the text
   *  is cut at 200 KB, so the whole text is read here, through the service, from the
   *  transcript. A message that carries a text and no step is opened as it is. */
  async openStepsFullText(sessionId, msg) {
    const title = String(msg.title || '');
    if (msg.stepId === undefined) return this.openStepsText(title, String(msg.text || ''));
    const ask = { type: 'fullText', sessionId, stepId: String(msg.stepId) };
    if (msg.generation !== undefined) ask.generation = msg.generation;
    const full = await this.stepsService.handle(ask);
    if (!full || !full.ok) return { type: 'openTextResult', ok: false, message: (full && full.message) || 'the text of that step could not be read' };
    return this.openStepsText(title, String(full.text || ''));
  }

  /** Opens a text as an untitled document in an editor tab. */
  async openStepsText(title, text) {
    try {
      const doc = await vscode.workspace.openTextDocument({ content: text, language: 'plaintext' });
      await vscode.window.showTextDocument(doc);
      return { type: 'openTextResult', ok: true };
    } catch (e) {
      return { type: 'openTextResult', ok: false, message: String((e && e.message) || e) };
    }
  }

  /**
   * exportSave { format: 'md' | 'pdf', name, content }: the story as the Steps page wrote it
   * out, saved where the save dialog says. Markdown is written as it is. For a PDF the
   * content is a page that a browser of this machine prints (pdf.cjs). On a machine without
   * such a browser the dialog asks for an .html file instead and says why: the page itself
   * is saved there and opened in the default browser, to be printed from there. Both ways
   * the page is sealed first, so nothing in it runs or loads. The only file written is the
   * one the dialog named.
   */
  async saveStepsExport(msg) {
    const reply = { type: 'exportSaveResult' };
    const format = msg.format === 'pdf' ? 'pdf' : 'md';
    const content = typeof msg.content === 'string' ? msg.content : '';
    if (!content) return Object.assign(reply, { ok: false, message: 'There is nothing to export.' });
    const asPage = format === 'pdf' && !this.findPdfBrowser();
    const ext = format === 'md' ? 'md' : asPage ? 'html' : 'pdf';
    const folders = vscode.workspace.workspaceFolders || [];
    const dir = folders.length && folders[0].uri && folders[0].uri.fsPath ? folders[0].uri.fsPath : require('os').homedir();
    const target = await vscode.window.showSaveDialog({
      title: asPage ? 'No Chrome, Edge or Chromium to print a PDF with: save the story as a page and print it from your browser' : 'Export the story',
      defaultUri: vscode.Uri.file(path.join(dir, exportFileName(msg.name) + '.' + ext)),
      filters: ext === 'md' ? { Markdown: ['md'] } : ext === 'pdf' ? { PDF: ['pdf'] } : { 'Web page': ['html'] },
    });
    if (!target) return Object.assign(reply, { ok: false, cancelled: true });
    const saved = target.fsPath;
    try {
      if (ext === 'md') {
        await fs.promises.writeFile(saved, content, 'utf8');
      } else if (ext === 'html') {
        const sealed = pdf.sealHtml(content);
        if (!sealed) return Object.assign(reply, { ok: false, message: 'The page to save has no head.' });
        await fs.promises.writeFile(saved, sealed, 'utf8');
        await vscode.env.openExternal(vscode.Uri.file(saved));
        return Object.assign(reply, { ok: true, message: 'No Chrome, Edge or Chromium was found to print a PDF with. The story is saved as '
          + path.basename(saved) + ' and opened in your browser: print it to PDF there.' });
      } else {
        const printed = await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: 'Printing the story to a PDF' },
          () => this.htmlToPdf(content, saved),
        );
        if (!printed.ok) return Object.assign(reply, { ok: false, message: printed.message });
      }
    } catch (e) {
      return Object.assign(reply, { ok: false, message: 'The export could not be written: ' + String((e && e.message) || e) });
    }
    this.offerSavedExport(saved, format);   // a toast with Open and Show in folder; not waited for
    return Object.assign(reply, { ok: true, message: 'Saved ' + saved });
  }

  offerSavedExport(file, format) {
    const uri = vscode.Uri.file(file);
    Promise.resolve(vscode.window.showInformationMessage('Saved ' + path.basename(file), 'Open', 'Show in folder')).then(async (choice) => {
      if (choice === 'Show in folder') await vscode.commands.executeCommand('revealFileInOS', uri);
      else if (choice === 'Open' && format === 'pdf') await vscode.env.openExternal(uri);
      else if (choice === 'Open') await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri));
    }).catch((e) => { this.log.warn('export: ' + String((e && e.message) || e)); });
  }

  // -- ending ----------------------------------------------------------------------------

  /**
   * Close the session's Claude Code tab in this window: the one Claude Code tab whose label is the
   * session's title. None, or more than one (two sessions with one title), and the tabs stay.
   * Callers ask mayCloseTabOf first: a tab here with the title of another window's running
   * session is a different session.
   */
  async closeClaudeTab(sessionId, title) {
    const groups = vscode.window.tabGroups;
    if (!groups || !title) return false;
    const want = claudeTabTitle(title);
    const tabs = [];
    for (const g of groups.all) for (const t of g.tabs) if (isClaudeTab(t) && String(t.label).trimEnd() === want) tabs.push(t);
    if (tabs.length !== 1) {
      if (tabs.length > 1) this.log.info('archive ' + sessionId + ': ' + tabs.length + ' Claude Code tabs carry its title; left open');
      return false;
    }
    try {
      await groups.close(tabs[0]);
      this.log.info('archive ' + sessionId + ': closed its Claude Code tab');
      return true;
    } catch (e) {
      this.log.warn('archive ' + sessionId + ': its Claude Code tab did not close: ' + String((e && e.message) || e));
      return false;
    }
  }

  /**
   * After a poll: a session archived on the board since the previous poll (in any window, or the
   * browser page) loses its Claude Code tab in this window. The first poll of this window only
   * takes note, so a tab restored for a session archived long ago stays.
   */
  closeTabsOfNewlyArchived(prev, snap) {
    let ids = null;
    try { ids = core.readArchivedStrict(); } catch (_) { ids = null; }
    if (!ids) return;                                      // a failed read is no news: the last good one stays the reference
    const before = this.archivedSeen;
    this.archivedSeen = ids;
    if (!before) return;
    const memo = {};                                       // the archived sessions are read once for this poll
    for (const id of ids) {
      if (before.has(id)) continue;
      const row = rowIn(prev, id) || rowIn(snap, id);
      if (this.mayCloseTabOf(row, snap, memo)) this.closeClaudeTab(id, row.title).catch(() => { /* logged inside */ });
    }
  }

  /** ✕ (end) and ⤓ (archive: end, then keep the session off the board) share this path. */
  async endSession(sessionId, force, archive) {
    const row = this.sessionRow(sessionId);
    const label = row ? (row.title || row.name) : sessionId.slice(0, 8);
    const verb = archive ? 'Archive' : 'End';
    let result = await core.endSession(sessionId, { force, archive });
    if (result.code === 'needs-force') {
      const choice = await vscode.window.showWarningMessage(
        label + ' is ' + result.status + '. ' + (archive
          ? 'Archive it? This ends it and everything it started; in-flight work is lost.'
          : 'End it and everything it started? In-flight work is lost.'),
        { modal: true }, verb + ' session');
      if (choice !== verb + ' session') {
        this.post({ type: 'endResult', sessionId, ok: false, code: 'cancelled', message: 'cancelled' });
        return;
      }
      result = await core.endSession(sessionId, { force: true, archive });
    }
    const moveError = result.archived ? (result.moveError || null) : null;
    this.log.info((archive ? 'archive ' : 'end ') + sessionId + ': ' + result.code + (result.archived ? ' +archived' : '') + (result.moved ? ' +moved' : '')
      + (result.message ? ' (' + result.message + ')' : '') + (result.archiveError ? '; archive failed: ' + result.archiveError : '')
      + (moveError ? '; move failed: ' + moveError : '')
      + (result.keptError ? '; card record not removed: ' + result.keptError : ''));   // its window drops it after a minute; closed before that, the card shows once more
    this.post({ type: 'endResult', sessionId, ok: result.ok, code: result.code, message: result.message || '', archived: Boolean(result.archived), archiveError: result.archiveError || null, moved: Boolean(result.moved), moveError });
    if (result.ok && result.archived && this.mayCloseTabOf(row)) await this.closeClaudeTab(sessionId, row.title);   // ended first, so Claude Code has nothing running to ask about; another window closes its own
    if (result.ok && result.archiveError) vscode.window.showWarningMessage('Ended, not archived: ' + label + ' (' + result.archiveError + ')');
    else if (result.ok && moveError) vscode.window.showWarningMessage('Archived on the board; transcript not moved: ' + moveError);
    else if (result.ok) vscode.window.setStatusBarMessage((result.archived ? 'Archived: ' : 'Ended: ') + label, 3000);
    else if (result.code !== 'cancelled') vscode.window.showWarningMessage('Could not ' + verb.toLowerCase() + ' ' + label + ': ' + (result.message || result.code));
    this.schedule(300);
  }

  // -- recycle context -----------------------------------------------------------------------

  /** Ask before the first use: the hook goes into the user's own settings.json. True when it is on. */
  async turnOnRecycle() {
    if (core.recycle.state() && core.recycle.state().on) return true;
    if (!this.claudeHandOverOk()) throw new Error('Recycle context needs Claude Code ' + BoardProvider.STEER_MIN_CLAUDE_VERSION + ' or newer in this window');
    const choice = await vscode.window.showInformationMessage('Turn on Recycle context?', {
      modal: true,
      detail: 'One click saves what a session is doing, compacts its context in the same process and lets it go on.\n\n'
        + 'This adds a hook of the board to six events in your Claude Code settings.json (SessionStart, CwdChanged, FileChanged, Stop, ConfigChange, PreCompact). '
        + 'A copy of the file is kept beside it, and "Session Board: Turn Off Recycle Context" takes the hook out again.\n\n'
        + 'Sessions that are open now can use it while they work, or from their next start, resume, compact or folder change on.',
    }, 'Turn on');
    if (choice !== 'Turn on') return false;
    core.recycle.turnOn();
    this.log.info('recycle context turned on');
    return true;
  }

  /** The two commands. */
  async setRecycle(on) {
    try {
      const r = on ? { ok: await this.turnOnRecycle() } : core.recycle.turnOff();
      if (on && r.ok) core.recycle.refreshHook();           // on already: an update that failed at the start gets another try
      if (r.ok) vscode.window.showInformationMessage('Recycle context is ' + (on ? 'on.' : 'off.'));
      else if (r.message) vscode.window.showWarningMessage('Recycle context was not turned off: ' + r.message);
    } catch (e) {
      vscode.window.showErrorMessage(String((e && e.message) || e));
    }
    this.schedule(300);
  }

  async recycle(sessionId) {
    let result;
    const row = this.sessionRow(sessionId);
    const wasOn = Boolean(core.recycle.state() && core.recycle.state().on);
    try {
      result = await this.turnOnRecycle() ? core.recycle.request(row) : { ok: false, code: 'cancelled', message: '' };
      if (!wasOn && result.code === 'later') {                  // the usual first click: turned on as asked, and not a failure
        vscode.window.showInformationMessage('Recycle context is on. ' + (row.title || row.name) + ' was open before, so it can use it while it works, or from its next start, resume, compact or folder change on.');
        result = { ok: false, code: 'turned-on', message: '' };
      }
    } catch (e) {
      result = { ok: false, code: 'error', message: String((e && e.message) || e) };
    }
    if (result.ok) this.recycles.set(sessionId, result.id);
    this.log.info('recycle ' + sessionId + ': ' + (result.ok ? 'requested' : result.code + (result.message ? ' (' + result.message + ')' : '')));
    this.post({ type: 'recycleResult', sessionId, ok: result.ok, code: result.code || '', message: result.message || '' });
    this.schedule(300);
  }

  /** The requests made from this window, to their end. One that did not compact gets /compact into its chat box: the checkpoint comes back after that too. */
  async followRecycles(snap) {
    for (const [sessionId, id] of this.recycles) {
      const req = core.recycle.requestOf(sessionId);
      if (!req && !core.recycle.requestGone(sessionId)) continue;   // there, but this poll could not read it: the next one does
      const row = snap.sessions.find((s) => s.sessionId === sessionId);
      if (req && req.id === id && req.phase !== 'done' && req.phase !== 'failed') continue;
      this.recycles.delete(sessionId);
      if (!req || req.id !== id) continue;
      const label = row ? (row.title || row.name) : sessionId.slice(0, 8);
      if (req.phase === 'done') {
        this.log.info('recycle ' + sessionId + ': done');
        vscode.window.setStatusBarMessage('Recycled: ' + label, 5000);
        continue;
      }
      this.log.warn('recycle ' + sessionId + ': ' + req.reason);
      // Only into the process that was asked: a session that ended since is not opened again.
      const sameProcess = Boolean(row) && Number(row.pid) === Number(req.pid);
      const sent = req.manual && sameProcess ? await this.deliverToSession(sessionId, '/compact', { kind: 'recycle' }) : null;
      vscode.window.showWarningMessage('Not recycled: ' + label + ' (' + req.reason + ').' + (!sent ? ''
        : sent.ok ? ' Its checkpoint is saved and /compact is in its chat box: press Enter within ten minutes, then tell it to go on.'
        : ' Its checkpoint is saved: run /compact in the session within ten minutes, then tell it to go on.'));
    }
  }

  /** ⤒ on a row, or a click on an archived live row: the transcript comes back and the session shows on the board again. */
  async unarchive(sessionId) {
    try {
      const r = await core.unarchiveSession(sessionId);
      const restoredTo = (r && r.restoredTo) || null;
      this.log.info('unarchive ' + sessionId + (restoredTo ? ': ' + restoredTo : ''));
      this.post({ type: 'unarchiveResult', sessionId, ok: true, restoredTo });
    } catch (e) {
      const message = String((e && e.message) || e);
      this.log.error('unarchive ' + sessionId + ' failed: ' + message);
      this.post({ type: 'unarchiveResult', sessionId, ok: false, message });
    }
    this.schedule(0);
  }

  /** The bell on a row: the shared mute marker is written or removed, the page hears the outcome, the next snapshot carries the flag. */
  setMuted(sessionId, muted) {
    let ok = true;
    let message = '';
    try {
      if (muted) core.muteSession(sessionId); else core.unmuteSession(sessionId);
      this.log.info((muted ? 'mute ' : 'unmute ') + sessionId);
    } catch (e) {
      ok = false;
      message = String((e && e.message) || e);
      this.log.error((muted ? 'mute ' : 'unmute ') + sessionId + ' failed: ' + message);
    }
    this.post({ type: 'muteResult', sessionId, ok, muted: ok ? muted : false, message });
    this.schedule(0);
  }

  /** The lock button, a drop or a keyboard move on the page: core checks and writes the request; the page hears the outcome under its seq, the next snapshot carries the slots. */
  setLocks(m) {
    const seq = Number.isFinite(Number(m.seq)) && m.seq != null ? Number(m.seq) : null;
    let ok = true;
    let message = '';
    try {
      // `within` (the container of the request's entries) only when the page named one: null is the window section
      const done = core.setLocks(Object.assign({ set: m.set, move: m.move, clear: m.clear }, 'within' in m ? { within: m.within } : {}));
      this.log.info('locks: ' + done.set + ' set, ' + done.moved + ' moved, ' + done.cleared + ' cleared');
    } catch (e) {
      ok = false;
      message = String((e && e.message) || e);
      this.log.error('locks failed: ' + message);
    }
    this.post({ type: 'locksResult', ok, seq, message });
    this.schedule(0);
  }

  /** One group gesture of the page (create, rename, fold, order, delete, move): handed to core whole, answered with the page's seq. */
  setGroups(m) {
    const seq = Number.isFinite(Number(m.seq)) && m.seq != null ? Number(m.seq) : null;
    let ok = true;
    let message = '';
    try {
      const req = {};
      for (const k of GROUP_FIELDS) if (k in m) req[k] = m[k];
      const done = core.setGroups(req);
      this.log.info('groups: ' + done.op + (done.group !== undefined ? ' to ' + (done.group || 'no group') : '') + (done.locked ? ', locked' : ''));
    } catch (e) {
      ok = false;
      message = String((e && e.message) || e);
      this.log.error('groups ' + String(m.op) + ' failed: ' + message);
    }
    this.post({ type: 'groupsResult', ok, seq, message });
    this.schedule(0);
  }

  /** The header's "auto | running | all" switch: the board-wide file; every window follows with its next snapshot. */
  setShowMode(show) {
    let ok = true;
    let message = '';
    try {
      core.setShowMode(String(show || ''));
      this.log.info('show ' + show);
    } catch (e) {
      ok = false;
      message = String((e && e.message) || e);
      this.log.error('show mode failed: ' + message);
    }
    this.post({ type: 'showModeResult', ok, show: ok ? String(show) : null, message });
    this.schedule(0);
  }

  /** ⤓ on an ended row: the archive marker, then the transcript move; the page hears the outcome. */
  async archivePast(sessionId) {
    const row = this.sessionRow(sessionId);
    const r = await core.archivePast(sessionId);
    if (!r.ok) this.log.warn('archive ' + sessionId + ' failed: ' + r.message);
    else this.log.info('archive ' + sessionId + ' (ended)' + (r.moveError ? ': transcript not moved: ' + r.moveError : ''));
    if (r.ok && r.moveError) vscode.window.showWarningMessage('Archived on the board; transcript not moved: ' + r.moveError);
    this.post({ type: 'archivePastResult', sessionId, ok: Boolean(r.ok), message: r.ok ? '' : r.message });
    if (r.ok && this.mayCloseTabOf(row)) await this.closeClaudeTab(sessionId, row.title);
    this.schedule(0);
  }

  // -- unseen and titles -----------------------------------------------------------------

  /** The seen marker: an unseen row leaves the Unseen group with the next snapshot. */
  markSeen(sessionId) {
    try { core.markSeen(sessionId); } catch (e) { this.log.warn('seen marker for ' + sessionId + ' failed: ' + String((e && e.message) || e)); }
  }

  /**
   * ✎ on a row: a small model suggests a title; Claude Code keeps it.
   *   a running session in a VS Code window ──▶ handToClaude: the suggestion on the clipboard,
   *     the session opened in its window and Claude's own rename box (Claude tells the CLI, so
   *     the name survives the next answer) ──▶ retitleResult code handed
   *   any other ──▶ an input box prefilled with the suggestion ──▶ Escape: code cancelled;
   *     Enter: core.renameSession writes Claude's title ──▶ retitleResult with the title
   * The page hears retitleResult on every outcome, so its ✎ never stays busy.
   */
  async retitle(sessionId) {
    const reply = (r) => this.post(Object.assign({ type: 'retitleResult', sessionId, ok: false, title: null, message: '' }, r));
    try {
      const row = this.sessionRow(sessionId);
      const suggestion = await core.suggestTitle(sessionId);
      if (suggestion.ok) this.log.info('title suggestion for ' + sessionId + ': "' + suggestion.title + '"');
      else this.log.warn('title suggestion for ' + sessionId + ' failed: ' + (suggestion.message || suggestion.code));
      if (row && row.window && core.pidAlive(row.pid)) {
        await this.handToClaude(row, suggestion.ok ? suggestion.title : null);
        return reply({ ok: true, code: 'handed' });
      }
      const current = (row && row.title) || '';
      const typed = await vscode.window.showInputBox({
        title: 'Session title (written where Claude Code reads it)',
        prompt: suggestion.ok ? 'Suggested from the progress so far; edit or replace it' : 'No suggestion (' + (suggestion.message || suggestion.code) + '); type a title',
        value: suggestion.ok ? suggestion.title : current,
        validateInput: (v) => (v && v.trim() ? undefined : 'Enter a title'),
      });
      if (typed === undefined) return reply({ code: 'cancelled' });
      const result = core.renameSession(sessionId, typed);
      if (result.code === 'claude-owned') {               // it started running meanwhile
        if (row) await this.handToClaude(row, typed.trim());
        return reply({ ok: true, code: 'handed' });
      }
      if (!result.ok) {
        this.log.warn('rename ' + sessionId + ' failed: ' + (result.message || result.code));
        return reply({ code: result.code, message: result.message || result.code });
      }
      this.log.info('rename ' + sessionId + ': "' + result.title + '"' + (result.warning ? ' (' + result.warning + ')' : ''));
      if (result.warning) vscode.window.showWarningMessage('Renamed, but ' + result.warning);
      reply({ ok: true, title: result.title });
      this.schedule(0);
    } catch (e) {
      const message = String((e && e.message) || e);
      this.log.error('rename ' + sessionId + ' failed: ' + message);
      reply({ message });
    }
  }

  /**
   * A running session keeps the name its CLI holds, so its rename goes through Claude Code:
   * the text goes onto the clipboard, then Claude's rename box opens in the session's window
   * (here, or through the board running there, 0.11.0 or newer). Without such a board the
   * message says where to rename.
   */
  async handToClaude(row, text) {
    if (text) await vscode.env.clipboard.writeText(text);
    const hint = text ? 'Suggested title copied: paste it into Claude Code\'s rename box.' : 'Rename the session in Claude Code\'s rename box.';
    const owner = await core.exthostForPid(Number(row.pid));
    if (owner === process.pid) {
      vscode.window.setStatusBarMessage(hint, 8000);
      await this.openClaudeRename(row.sessionId);
      return;
    }
    const win = await core.windowForPid(Number(row.pid));
    const board = win ? core.boardAlive(win.exthostPid) : null;
    if (win && board && core.versionAtLeast(core.boardVersion(win.exthostPid), '0.11.0')) {
      try {
        await core.focusSession(row.sessionId, win.windowId, { viaBoard: board, route: 'rename' });
        vscode.window.setStatusBarMessage(hint, 8000);
        return;
      } catch (e) { this.log.warn('rename hand-over failed: ' + String((e && e.message) || e)); }
    }
    vscode.window.showInformationMessage('That session runs in another window without a current Session Board. Rename it there in Claude Code' + (text ? ' (the suggested title is on the clipboard).' : '.'));
  }

  /** Open the session here and Claude Code's rename box for it; nothing runs when the session could not be revealed. */
  async openClaudeRename(sessionId) {
    if (!(await this.revealHere(sessionId))) {
      vscode.window.showInformationMessage('The session could not be opened here; rename it in Claude Code.');
      return false;
    }
    try {
      await vscode.commands.executeCommand('claude-vscode.renameSessionTab');
      return true;
    } catch (e) {
      this.log.warn('claude-vscode.renameSessionTab failed: ' + String((e && e.message) || e));
      vscode.window.showInformationMessage('Claude Code did not open its rename box; use "Claude Code: Rename Session Tab" on the session.');
      return false;
    }
  }

  // -- search ----------------------------------------------------------------------------

  cancelSearch() {
    if (this.searchAbort) { this.searchAbort.abort(); this.searchAbort = null; }
    if (this.searchRequestId) core.cancelSearch(this.searchRequestId);
  }

  async search(query, content, requestId) {
    this.cancelSearch();                           // a newer search supersedes the running one
    const ac = new AbortController();
    this.searchAbort = ac;
    this.searchRequestId = requestId;
    const runIt = () => core.searchSessions(query, { content, requestId, signal: ac.signal, appRoot: vscode.env.appRoot });
    let result;
    try {
      result = content
        ? await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: 'Session Board: searching transcripts…', cancellable: true },
          (_progress, token) => { token.onCancellationRequested(() => ac.abort()); return runIt(); })
        : await runIt();
    } catch (e) {
      result = { requestId, query, content, total: 0, shown: 0, partial: true, partialReason: String((e && e.message) || e), rows: [] };
    }
    if (this.searchRequestId !== requestId) return;   // superseded while running
    this.log.info('search "' + query + '"' + (content ? ' +content' : '') + ': ' + (result.total || 0) + ' hits' + (result.partial ? ' (partial)' : ''));
    this.post({ type: 'searchResult', data: result });
  }

  async pickAndOpen() {
    if (!this.last) await this.refresh();
    const rows = ((this.last && this.last.sessions) || []).slice();
    const rank = { waiting: 0, busy: 1, idle: 2 };
    const putAway = (s) => Boolean(s.archived) && s.status !== 'waiting';   // archived rows sort last
    rows.sort((a, b) => (putAway(a) ? 9 : (rank[a.status] ?? 3)) - (putAway(b) ? 9 : (rank[b.status] ?? 3)));
    const items = rows.map((s) => ({
      label: (s.status === 'waiting' ? '$(warning) ' : s.status === 'busy' ? '$(sync~spin) ' : '') + (s.title || s.name),
      description: putAway(s) ? 'archived' : (s.status === 'waiting' ? (s.waitingFor || 'waiting') : s.status),
      detail: (s.window && s.window.label ? s.window.label + ' · ' : '') + s.cwd,
      sessionId: s.sessionId,
    }));
    const pick = await vscode.window.showQuickPick(items, { placeHolder: 'Open a Claude Code session', matchOnDetail: true });
    if (!pick) return;
    if (rows.some((s) => s.sessionId === pick.sessionId && s.archivedBy !== 'claude-code' && s.archived)) {   // an explicit open brings it back
      try { await core.unarchiveSession(pick.sessionId); this.log.info('unarchive ' + pick.sessionId + ' (picked)'); }
      catch (e) { this.log.warn('unarchive ' + pick.sessionId + ' failed: ' + String((e && e.message) || e)); }
    }
    await this.openSession(pick.sessionId);
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.cancelSearch();
  }
}

/** The binary inside the installed Claude Code extension, or null; core.cjs checks that it exists. */
function bundledClaude() {
  const ext = vscode.extensions.getExtension('anthropic.claude-code');
  const binary = (folder) => (folder ? path.join(folder, 'resources', 'native-binary', core.IS_WINDOWS ? 'claude.exe' : 'claude') : null);
  const own = binary(ext && ext.extensionPath);
  return own && fs.existsSync(own) ? own : binary(core.installedClaudeFolder());
}

function activate(context) {
  const log = vscode.window.createOutputChannel('Session Board', { log: true });
  const provider = new BoardProvider(context, log);
  context.subscriptions.push(
    log,
    vscode.window.registerWebviewViewProvider(VIEW_ID, provider, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.commands.registerCommand('sessionBoard.refresh', () => provider.refresh()),
    vscode.commands.registerCommand('sessionBoard.open', () => provider.pickAndOpen()),
    vscode.commands.registerCommand('sessionBoard.search', async () => {
      await vscode.commands.executeCommand(VIEW_ID + '.focus');
      provider.post({ type: 'focusSearch' });
    }),
    vscode.commands.registerCommand('sessionBoard.refreshUsage', () => provider.refreshUsage()),
    vscode.commands.registerCommand('sessionBoard.recycleOn', () => provider.setRecycle(true)),
    vscode.commands.registerCommand('sessionBoard.recycleOff', () => provider.setRecycle(false)),
    vscode.window.registerUriHandler({ handleUri: (uri) => provider.handleUri(uri) }),
    vscode.window.onDidChangeWindowState(() => provider.beat()),   // the other boards learn about a focus change within a poll
    vscode.window.tabGroups.onDidChangeTabs(() => provider.postActive()),        // the row of the session you are in follows your tab
    vscode.window.tabGroups.onDidChangeTabGroups(() => provider.postActive()),
    { dispose: () => provider.stop() },
  );
  log.info('activated in extension host ' + process.pid + ' as ' + ((context.extension && context.extension.id) || core.EXTENSION_ID));
  core.setClaudeCommand(bundledClaude);
  provider.logClaudeCommand();
  if (!core.IS_WINDOWS && !context.globalState.get('platformNoticeShown')) {
    context.globalState.update('platformNoticeShown', true);
    vscode.window.showInformationMessage(
      'Session Board: listing and search work here, but the window mapping and ending sessions need Windows in this version; jumps copy the resume command instead.');
  }
  try { core.recycle.refreshHook(); } catch (e) { log.warn('the Recycle context hook was not updated: ' + String((e && e.message) || e)); }
  provider.schedule(1500);
}

function deactivate() {}

module.exports = { activate, deactivate };
