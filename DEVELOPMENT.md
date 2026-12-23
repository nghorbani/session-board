# Contributing to Session Board

This page is for you if you want to change or extend the board from a fork of this
repository: what you need, how the pieces fit, where a change goes, how to test it and what a
pull request should bring. The user-facing pages are [README.md](README.md) (repository) and
[extension/README.md](extension/README.md) (the Marketplace listing).

## What you need

- Windows for the full feature set. The window mapping and ending a session use
  `Win32_Process` and `taskkill`; on macOS and Linux the list, the search and the usage strip
  work, and a click copies the resume command instead of jumping.
- Node 22.13 or newer (the page tests use the global `WebSocket`; the board reads VS Code's
  state database with `node:sqlite`).
- VS Code 1.100 or newer with the Claude Code extension installed. The board in VS Code runs the
  binary that extension ships; the browser page (`start.ps1`) needs a current `claude` on PATH.
- ripgrep (`rg`) on PATH for content search; VS Code's bundled copy is found automatically.
- Chrome or Edge for the page tests and the README screenshots. Without one the page suite is
  skipped with a reason; set `SCREENSHOT_BROWSER` to any Chromium executable otherwise.
- PowerShell 7 for `build.ps1` and `start.ps1`.

## Layout

```
session-board/
  extension/                  the VS Code extension; everything the package ships lives here
    package.json              manifest: activity-bar container "Session Board", webview view, commands
    extension.js              VS Code host: polling, badge, open/end/search, URI handler
    notify.cjs                which waiting and done events a window announces, and where
    core.cjs                  data layer: sessions, transcript facts, window mapping, jump, end,
                              archive, search, usage limits and the signed-in account
    index.html                the page; runs in the webview and in a browser
    steps.cjs                 transcript reader of the Steps tab: index, active path, steps, sections
    steps-service.cjs         the Steps tab's messages: open, bodies, search, follow, notes, send
    notes.cjs                 the notes store, one file per note
    recycle-hook.cjs          Recycle context: the hook Claude Code runs, and the records it shares with the board
    recycle.cjs               Recycle context, board side: on and off, requests, what a row may ask for, cleanup
    pdf.cjs                   the PDF export: finds a Chromium-based browser and prints a page with it
    steps.html                the Steps page; runs in a webview panel and in a browser
    README.md                 Marketplace page
    CHANGELOG.md              one plain line per user-visible change, grouped by version
    media/                    icons and the README screenshots (rendered, never hand-edited)
    tests/                    node --test suites, see "Tests"
    tests/shim/               stand-ins: claude-shim.js (the CLI), vscode.js (the API), host.cjs
    .vscodeignore             keeps tests/ out of the package
  server.cjs                  browser front end over the same core.cjs and index.html
  start.ps1                   runs server.cjs and opens the browser
  build.ps1                   tests, packages the .vsix with vsce 4 and installs it
  tools/screenshot.cjs        renders the README screenshots with example data: the board from
                              index.html, the Steps tab from steps.html over the real steps service
  tools/chrome.cjs            starts, drives and stops a headless Chromium (found by pdf.cjs's
                              findBrowser); used by the screenshot tool and by both page suites
  tools/release-notes.cjs     prints one CHANGELOG section, used by the release workflow
  .github/workflows/release.yml   builds and attaches the .vsix to a GitHub Release on a version tag
  LICENSE                     MIT, covers the root files too
```

## Running your changes

There are two loops, and most work happens in the first.

**Page and data layer in a browser.** `pwsh -File start.ps1` serves `index.html` over
`core.cjs` through `server.cjs` at <http://127.0.0.1:4317>. Edit and reload the tab; VS Code
itself needs no reload, and the page is the same file the webview shows. Every `/api/*` route needs the
per-run token the page embeds (`X-Board-Token`) and a matching Host/Origin; JSON replies are
`no-store`. Routes: `GET /api/sessions`, `POST /api/focus/<id>`,
`POST /api/end/<id>[?force=1][&archive=1]`, `POST /api/unarchive/<id>` (replies with `restoredTo`),
`GET /api/search?q=&content=0|1`, `POST /api/usage/refresh`, `POST /api/seen/<id>`,
`POST /api/title/suggest/<id>`, `POST /api/title/<id>?title=`, `POST /api/mute/<id>`, `POST /api/unmute/<id>`,
`POST /api/locks` (JSON body `{ set, move, clear, within }`), `POST /api/groups` (JSON body, one op),
`POST /api/order/show?show=auto|running|all`, `POST /api/archive/<id>` (an ended session).

**The VS Code host.** `pwsh -File build.ps1` runs the tests, packages the `.vsix` and installs
it (`-NoInstall` stops after packaging). What to expect from VS Code (seen on 1.138): a first
install of a new extension id hot-loads into every running window within seconds; an update to
an extension already activated in a window waits for that window to reload, and VS Code refuses
to replace a running extension. A reload restarts the window's extension host, which is the
parent process of every `claude.exe` in it, so do not reload a window whose sessions you still
need; a new window runs the newest installed version and shows every session anyway. The
Output panel channel **Session Board** logs each decision the host makes.

If the Session Board icon is missing from the activity bar of one workspace only, and not in
its "..." overflow either, while "View: Show Session Board" still opens the view: VS Code keeps
a per-workspace visibility list for activity-bar containers
(`workbench.activity.viewletsWorkspaceState` in that workspace's `state.vscdb`) and a stale
`visible: false` there is re-applied whenever the bar is rebuilt from storage. Reload that
window and, as soon as the icon appears, drag it one slot in the activity bar; the drag saves
the flag back as visible.

## Tests

```powershell
cd extension; npm test          # node tests/run.cjs: the suites in parallel, then the two page suites alone; build.ps1 runs this too
node tools/screenshot.cjs       # refresh extension/media/board.png, search.png and steps.png
node tools/screenshot.cjs steps # only the pictures named
```

Every suite isolates the board's data directory by setting `LOCALAPPDATA` and `XDG_DATA_HOME`
before it requires `core.cjs`; `SB_PROJECTS_DIR` and `SB_SESSIONS_DIR` point the data layer at
fixture folders, `SB_HEARTBEAT_DIR` moves the board heartbeats out of the OS temp dir, and
`SB_WINDOW_MAP` (`{"<pid>": {"windowId": N, "exthostPid": P}}`) gives rows a window without
PowerShell or `exthost.log`, and `SB_VSCODE_EXTENSIONS_JSON` stands in for the list of extensions
VS Code has installed. Nothing in the suites touches your real sessions or needs Claude Code
installed.

- `usage.test.cjs`: the usage and account path of `core.cjs` against `tests/shim/claude-shim.js`,
  which stands in for the CLI. `SB_SHIM_MODE` picks the usage reply (`ok`, `hang`, `garbage`,
  `exit2`, `error`), `SB_SHIM_AUTH` the `auth status` reply (`ok`, `notice`, `loggedout`,
  `fail`, `hang`), `SB_SHIM_TITLE` the title call's reply (`ok`, `fail`, `empty`, `hang`);
  `SB_SHIM_BODY` substitutes a whole usage body.
- `claude-command.test.cjs` and `claude-command-host.test.cjs`: which Claude Code binary runs (the
  extension's own, else PATH), and the messages for one that is too old (`SB_SHIM_OLD=1`),
  crashes or is missing.
- `context-limit.test.cjs`: which auto-compact window a row is measured against (the one of its
  model in `modelSettings`, else the one at the top level), on running and ended rows.
- `refresh-usage.test.cjs` and `archive-host.test.cjs`: `extension.js` booted by
  `tests/shim/host.cjs` against `tests/shim/vscode.js`, which records registered commands,
  status-bar messages, warnings and log lines so a test can assert on them.
- `archive.test.cjs`: the archive marker store, the end path of `core.cjs` (registry records
  and processes faked through the shim's `stop` branch), and the transcript stow and restore
  with their recovery paths (`link` and `unlink` failures injected).
- `claude-archive.test.cjs`: Claude Code's archive read from a `state.vscdb` built in the test
  (`SB_CODE_USER_DIR`), its cache and failure paths, and `archivedBy` on rows. Every suite
  points `SB_CODE_USER_DIR` at a temp dir so none reads the real database.
- `page.test.cjs`: `index.html` in headless Chrome over the DevTools protocol against an
  in-test HTTP server that plays scripted `/api` answers. Skipped when no Chromium is found.
  Rows are driven with real input (`Input.dispatchMouseEvent` and `Input.dispatchKeyEvent`):
  `page.act(sid, act)` points at the row so its ⋯ shows, presses it and presses the menu item,
  and fails when either is hidden or disabled; `page.menu(sid)` reads what a menu offers.
  The pages run with focus emulation on (a background tab gets no focus events otherwise),
  aim only once a row has stopped gliding, and aim again when a poll moved the row away.
  The last case compares the board at 300 px with `tests/golden/board-300.png` (at most
  0.5 % of the pixels off by more than 16 levels), only under the Chrome major version the
  picture was taken with; `SB_BLESS=1` takes a new picture, and a failed comparison leaves
  `board-300.actual.png` beside it.
- `manifest.test.cjs`: pins `publisher`, `name` and `displayName`; see "Conventions".
- `release-notes.test.cjs`: the changelog has a section for the manifest version and the
  release-notes script prints it.
- `unseen.test.cjs`: the unseen and seen markers, `noteAnswer()` and the `unseen` flag on
  snapshot rows, and which title a row shows (custom-title line, sidecar, generated).
- `title.test.cjs`: the transcript excerpt (also with a prompt buried behind megabytes of
  tool output), the cleaning of the model's reply, `suggestTitle()` against the shim, and
  `renameSession()`: the line and the sidecar for a session that is not running, `claude-owned`
  for a running one.
- `unseen-host.test.cjs`: opening marks a session seen, the `seen` and `copyText` messages, and
  ✎: the prefilled box and the write, the hand-over to Claude Code's rename box for a running
  session (here, through the `/rename` route of the board in its window, or a message).
- `server-title.test.cjs`: `server.cjs` answering the title write route.
- `muted.test.cjs`: the muted marker store (existence is the flag), the move of 0.10.0
  `blinded\` markers (and its race), pruning by liveness and transcript presence, the `muted`
  flag on rows, heartbeat names, the window label and `focusedPeerAt()`.
- `muted-host.test.cjs`: the `mute` and `unmute` messages, the badge, the notifier as the host
  wires it (VS Code toasts, the Windows path), `handleUri` marking a session seen, the focus
  heartbeat, and `thisWindowId` on the posted snapshot.
- `server-mute.test.cjs`: `server.cjs` as a child process answering the mute routes.
- `notify.test.cjs`: `notify.cjs` with plain fakes: which events are announced, the routing
  table (focused, focused peer, pending, Windows path), batching, release and retry.
- `notices.test.cjs`: notice claims, the toast XML and the PowerShell script (no session text
  in it), through the `SB_TOAST_LOG` dry run.
- `heartbeats.test.cjs`: the heartbeat readers delete records older than a day and leftover
  `.tmp` files, keep fresh and merely stale ones, and `boardAlive()` answers against a temp
  installed-extension list.
- `locks.test.cjs`: the lock store (`setLocks()` checks the whole request before the first
  write; `move` never creates a lock), `lockSlot` on the snapshot, `reconcileLocks()` (archived
  on the board or in Claude Code, a session without a transcript, one younger than the file
  index), the lock that goes with a board archive, and the old order files left alone.
- `kept.test.cjs`: the kept cards in `core.cjs`. The tracker of a host lifetime (one record
  per running session of its window, none for another window's row, an archived row or a
  window without a folder; the 60 s before a record of an ended session goes; a record of
  another lifetime left alone; a newer process of the same session; a row whose process is
  gone; a removal that fails once; a record that went missing written again; a window lookup
  that fails for over a minute), a record and a lock that cannot be read for a moment, an explicit
  end, an end held open at a gate in the `claude stop` shim while its window writes a record
  (for the process being ended, for one started since, for one started before the end was
  asked for; and with a row that has no start time, for a process started before and for
  one started after the request), `run` in the heartbeat, the `kept` flag of
  `listedSessions()`
  (a dead lifetime, a live one, another folder, a junction and its target, no row added or
  moved, a dead host that owns no folder) and `reconcileKept()` (an archive, a transcript that
  is gone, a session resumed in a process younger than its record).
- `kept-host.test.cjs`: one `run` per activation in every heartbeat and in the tracker; a poll
  hands the tracker the running rows and the first workspace folder, not on a stale snapshot
  and not after `stop()`; a tracker that throws leaves the poll intact and is logged once; an
  end that left a card's record behind says so in the log.
- `activity.test.cjs`: `lastMessageAt()` (top level only, cut lines, bad dates, the larger
  second read) and `activityAt` and `workingSince` on the snapshot across the status changes.
- `locks-host.test.cjs`: the `locks`, `showMode` and `archivePast` messages and their replies,
  the retired `order` and `sortMode` messages, and `claudeCode.claudeProcessWrapper` reaching
  `snapshot()`.
- `ended.test.cjs`: `listedSessions()` (the root's folder and its real path's, no worktree
  folders, programmatic and daemon sessions left out, archived and stowed rows apart, which
  window owns a session), an unreadable Claude Code archive, the show store with the file
  format older boards read, `archivePast()`.
- `server-locks.test.cjs`: `server.cjs` as a child process answering the lock, show and archive routes; the retired order routes are 404.
- `groups.test.cjs`: `groups.cjs` on a temp folder: every op and every refusal before the first
  write, the effective group, a group file that does not parse (skipped, logged once, kept),
  failed folder reads (last good result, nothing deleted), reconcile, a failure part way, and
  two stores on one folder as two windows.
- `groups-core.test.cjs`: `within` on real lock files (set refused outside its container, move
  and clear only in it, a 0.13.0 record as a window lock), a move with a lock, the snapshot's
  `groups`, `groupId` and `lockGroup`, and another window's store on the same data folder.
- `groups-host.test.cjs`: the `groups` message (op fields only, `groupsResult` with the seq) and
  `within` on the `locks` message.
- `server-groups.test.cjs`: `POST /api/groups` and `within` on `POST /api/locks`.
- `archive-tabs-host.test.cjs`: Archive closes the session's Claude Code tab: after an archive
  that worked (running and ended), by title cut to 200 code points, never when two tabs match or
  the archive failed; and on the poll that first sees a board archive, with a failed folder read
  taken as no news.
- `shim/transcript.cjs`: the transcript line constructors that `steps.test.cjs` and
  `steps-service.test.cjs` share.
- `steps.test.cjs`: `steps.cjs` against JSONL written into a temp dir: the active path across a
  retry and a compaction, split responses, tool results off the path, questions and their
  answers, a message typed mid-turn, backward reading in chunks (progress calls and bytes
  read follow the file size, not the line count), growth, a partial last line, sections,
  active time and the figures of a section's facts line.
- `pdf.test.cjs`: `pdf.cjs` with a function in place of the browser (the arguments, the sealed
  page, no file left after a failed print), and one print with a browser of the machine
  when there is one.
- `steps-service.test.cjs`: `steps-service.cjs` with a fake timer: the first reply before the
  whole index, progress pushes spaced in time, every push carrying the compact records of the
  steps it adds, follow, search (ripgrep faked, the Node scan, the 500 cap, notes), the seen
  marker, the note messages and the hand-over text.
- `notes.test.cjs`: the notes store: one file per note, sent records as files of their own,
  the 16 KB cap, an edit racing a delete, two writers at once, pruning; and
  `writeJsonAtomic()`, which the locks and the kept records of `core.cjs` use too: a write
  that fails leaves no temp file and reports its own failure.
- `recycle-hook.test.cjs`: `recycle-hook.cjs` as a child process with an event on stdin, over a temp
  data folder and project folder: every phase, a checkpoint that is missing, cut or long, a
  `git status` that does not answer, the settings file byte for byte the same afterwards, the guards for other sessions and for
  subagents, six processes that want one folder, and the cleanup after a dead process.
- `recycle.test.cjs`: `recycle.cjs`: on and off in a `settings.json` with the user's own hooks, the
  installed hook and its version, settings of 0.15.0 brought up to date, what blocks a row, expiry
  and the sweep.
- `recycle-core.test.cjs`: `recycle` on the snapshot and its rows, and a failed poll that ends no request.
- `recycle-host.test.cjs`: the `recycle` message, the question before the first use, the requests of
  a window followed to their end (also past a poll that cannot read one), and `/compact` only into
  the process that was asked.
- `steps-host.test.cjs`: the Steps panel of `extension.js` against the fake `vscode`: one panel
  per session, links (web, folder, file, Markdown, `file:line`, refused network paths, the
  question for a path outside the trusted folders), `revealHere()` with and without a prompt,
  `deliverToSession()` on every branch, and the `/steer` claim (fresh, stale, replayed).
- `server-steps.test.cjs`: `server.cjs` as a child process: the `/steps` page (nonce, nothing
  injected from the query), `POST /api/steps` with its 64 KB limit, the poll route, notes
  over HTTP and the copy-only answer to a send.
- `steps-page.test.cjs`: `steps.html` in headless Chrome like `page.test.cjs`, against scripted
  replies. A few tests set `fake.service` to the real `steps-service.cjs` over a transcript
  written in the test, so the page is checked against what the reader really sends; the
  sampler's `notices` lists every notice the page showed, which names the cause of a timeout.
  One test covers the VS Code transport end to end: it serves the panel's own html with a
  stand-in for `acquireVsCodeApi` and passes the page's messages through the panel handler
  of `extension.js` (booted by the host shim), with the real service and reader behind it.
  The page matches a reply to its request by `requestId` there, so a reply without it hangs;
  the panel handler therefore answers a request whose handling threw as well (`ok: false`
  with the message).

A change comes with a test in the matching suite. New CLI behaviour gets a shim mode, not a
real `claude` call; new page behaviour gets a scripted snapshot in the page suite.

## How it works

- `core.cjs` runs the `claude` binary inside the Claude Code extension (`setClaudeCommand()`; the
  one on PATH when there is none, or when it is too old, does not start or crashes) with `agents --json`
  (the built-in agent view renders only background sessions; the JSON lists every one) with
  `CLAUDE*` env vars stripped so it is not treated as a nested session, validates the row shape,
  and enriches rows.
- Live rows join their transcript `~/.claude/projects/<slug>/<sessionId>.jsonl` via a
  filename index (deriving the path from the cwd matches only two thirds of sessions).
  Context tokens come from the tail of the transcript, the same formula the context-guard
  hook uses; the heading is Claude Code's name: the newest `custom-title` line in the tail,
  else `<project dir>\<id>\custom-title.json` (the order Claude Code's own list uses), else
  the registry's user-set name, else the `ai-title` line; the last prompt comes from
  `last-prompt` lines. The facts cache keys on the transcript's size and mtime and the
  sidecar's mtime.
- **Window mapping**: a session's `claude.exe` is a child of its window's extension host
  (`Code.exe --type=utility --utility-sub-type=node.mojom.NodeService`); one `Win32_Process`
  query gives parents, evicted when a pid disappears. VS Code logs each window's extension-
  host pid in `%APPDATA%\Code\logs\<run>\window<N>\exthost\exthost.log`. Inside the
  extension, "this window owns it" is `parent === process.pid`.
- **Jump**: own window → `claude-vscode.editor.open(sessionId, …, { programmatic:
  'honor-preferred-location' })`; the sixth argument matters, since called bare that command
  opens an editor tab and rewrites `claudeCode.preferredLocation` to `panel`. Other window
  → `code --open-url "vscode://<board id>/open?session=<id>&windowId=<N>"` when that window
  runs the board (heartbeats in `%TEMP%\claude-sessions-board\board-<exthostPid>-<id>.json`,
  filtered to ids VS Code lists as installed; a record older than a day is deleted by the next
  board that reads it), else Claude Code's own handler, which always
  opens an editor tab. VS Code's `URLHandlerRouter` routes on `windowId=<N>` and the handling
  window force-focuses itself. A past session has no process to place it: `openPast()`
  asks `windowForTranscript()` (core.cjs) for the open window whose folder keys hold its newest
  transcript, the folders `listedSessions()` reads, and opens it there. The start folder cannot
  decide that, since a transcript keeps it after the repository has moved. With no such window a
  session whose start folder is in the workspace opens here, and for any other the resume command
  is copied.
- **End**: registry record `~/.claude/sessions/<pid>.json` must name the session, its status
  is re-read (busy/waiting needs an explicit force), the process must be `claude.exe` with a
  creation time within 5 s of the record (`procStart` FILETIME), then `taskkill /PID /T /F`
  and a wait until the pid is gone. Outcomes: `ended`, `needs-force`, `gone`, `mismatch`,
  `denied`, `partial`, `timeout`, `pending`, `unsupported`, `failed`. `gone` is only said
  about a pid that is not running: a missing record or a failed inspection of a live pid
  is refused (`mismatch` / `failed`). A row of `kind: background` (`claude --bg`) is not
  killed: those jobs belong to `claude daemon`, which runs each one under a pty host and
  respawns a killed process, so the board runs `claude stop <job id>` (the row's 8-character
  `id`) and waits for the pid to go; the conversation is kept and `claude --bg --resume
  <session id>` continues it under the same id.
- **The Archived list**: `snapshot()` asks `listedSessions()` for `withBoardArchived` always, so
  the ended sessions archived on the board (a marker or a stowed transcript) travel in every show
  mode; Claude Code's own archived ones still only with "all" (`withArchived`). The page puts
  every archived row it does not show in a list (running put away, ended board-archived) into the
  Archived list at the bottom, and a board-archived row shows Unarchive (`data-act="unarchive"`,
  the same `requestUnarchive()` as the menu) in the place of Archive.
- **The session you are in**: `activeSessionId()` takes the active tab when it is Claude Code's
  (else the last one while it is open), matches its label to the title of one session of this
  window (`thisWindowId`), and `postActive()` sends `activeSession` after every snapshot and on
  `tabGroups.onDidChangeTabs` / `onDidChangeTabGroups`; the page marks that row `active` with
  `aria-current`. Tests: `active-tab-host.test.cjs` and a webview page case.
- **Archive closes the tab**: Claude Code 2.1.337 has no command to close a session tab; its tabs
  are webview panels whose `viewType` names `claudeVSCodePanel`, labelled with the session title
  cut to 200 code points (a second tab with the same title is padded with spaces). After an
  archive that worked, `closeClaudeTab()` closes the one such tab whose trimmed label is the
  cut title, through `vscode.window.tabGroups.close()` (this window only). Every window's poll
  compares `readArchivedStrict()` with the set of its previous poll and closes the tab of each
  newly archived session by the title from the snapshot before; its first poll and a failed
  read only keep note. `mayCloseTabOf()` decides which window may close: a running session's
  tab only in its own window (its process's); an ended session's in any window that holds it.
  Either way not when another session carries the same title: a running one of this window, an
  ended or archived one of any window, counting the archived sessions the view leaves out.
  `claudeArchivedRows()` (core.cjs) lists those only when a tab is about to close, once per poll;
  it answers null while Claude Code's archive cannot be read, and the tab then stays.
- **Archive**: ⤓ is `endSession(id, { archive: true })`. `applyArchive()` records the id
  when the outcome is `ended`, `gone` or `unknown` (all "not running") as one marker file
  `%LOCALAPPDATA%\SessionBoard\archived\<id>.json` (no shared list, so windows and the
  browser page never overwrite each other); a marker write that fails after the kill comes
  back as `ok` with `archived: false` and `archiveError`. Then `stowTranscript()` moves
  `~/.claude/projects/<slug>/<id>.jsonl` to `%LOCALAPPDATA%\SessionBoard\transcripts\<slug>\<id>.jsonl`
  with `linkMove()` (a hard link, then the old name is unlinked; never a copy of a file a
  resumed session may still be writing, so a stow across volumes is refused). That is what
  makes Claude Code's sidebar drop the session: it lists the top-level `.jsonl` files of the
  project folder (seen on 2.1.299; an implementation detail, so check it after a Claude Code
  upgrade). The stowed location is the record and the marker stays `{at}`: a crash between
  the link and the unlink leaves one file under two names, which the next stow or restore
  completes. The move is refused, with `moveError` in the result and a warning, when the id
  sits in two project folders, when a registry record names it under a live pid (checked
  twice, the last time right before the link; a resume that starts after that keeps writing
  the same file under its new name), when a different file already sits at the archived path,
  or when the marker is gone (an unarchive in between; a marker that goes after the link is
  honoured by moving the file back, and one that goes after that last check leaves the file
  stowed until the next open restores it, since restoration keys on the stowed file, not the
  marker). ⤒, a click on a live archived row,
  and `openPast` go through `unarchiveSession()`: it awaits a pending end of the id, runs
  `restoreTranscript()` (`linkMove` back by slug, or `copyMove` through a `.part` file across
  volumes) and unlinks the marker only after; a restore onto a different file throws with
  both paths and keeps the marker, so ⤒ can retry. `snapshot()` and `searchSessions()` set
  `archived` and `archivedBy` (`board`, `claude-code`, `both`) on every row from the markers
  and from Claude Code's own `hiddenSessionIds`, read read-only from
  `%APPDATA%\Code\User\globalStorage\state.vscdb` (row `Anthropic.claude-code` of
  `ItemTable`, the default profile only, `node:sqlite`, one read per change of the file's stat
  and at least every 30 s; a failed read keeps the previous ids and is logged once per change).
  Only that row is read and nothing from it is logged beyond the ids. The page puts archived
  rows away unless they are waiting and offers ⤒ only for the board's own flag; a move or
  restore failure shows on the notice line above the groups.
- **Search**: ripgrep reads the transcripts, whole files, as a child process: one pass for
  the newest `aiTitle` per file, one for the newest `customTitle`, one for the first `cwd`,
  all with constant patterns; the content pass is `rg -i -l -F` with the query and its
  JSON-escaped form; snippets come from `rg --json -F` byte offsets sliced in JS, decoded
  from `message.content` when the match is conversation text. Results merge the live
  snapshot (union, so a live session without a transcript still appears), cap at 50, report
  `total`, `shown`, `partial`, `skipped`. All children are tracked per request and killed on
  cancel or supersede.
- **Usage limits**: `fetchUsage()` in core.cjs runs `claude -p --input-format stream-json
  --output-format stream-json --verbose --no-session-persistence --settings <file>
  --disable-slash-commands --strict-mcp-config --mcp-config <file>` (both files live in
  `%LOCALAPPDATA%\SessionBoard`, holding `{"disableAllHooks":true}` and `{"mcpServers":{}}`;
  files, not inline JSON, because `claude` from PATH goes through `cmd.exe`, where
  `launchClaude()` puts quotes around an argument but does not escape quotes inside it; the
  extension's `claude.exe` is started directly) and writes one line on stdin:
  `{"type":"control_request","request_id":"…","request":{"subtype":"get_usage","skip_behaviors":true}}`.
  The CLI answers with a `control_response` carrying `rate_limits` and exits; no model
  call, no hooks, no MCP servers, no transcript. `rate_limits.limits` is the list Claude
  Code's own usage panel renders (`kind` session / weekly_all / weekly_scoped with
  `scope.model.display_name`, `percent`, `resets_at`); the board reads that list first and
  falls back to the named objects (`five_hour`, `seven_day`, `seven_day_opus`, …) of the
  older shape. Everything else in `rate_limits` (experimental windows at 0%, `spend`,
  `seven_day_breakdown`) is ignored. This is the request the VS Code extension itself sends
  for its usage panel; the CLI's schema marks it experimental, so `parseUsageResponse()` is
  tolerant and reports a shape change explicitly. The result is cached in `usage-cli.json`
  (a failed probe keeps the last good windows and carries the error); `refreshUsageIfStale()`
  runs from the extension's poll (5 min visible, 15 hidden) and from the browser server's
  sessions route; probes are throttled to one per 15 s and a timeout kills the process tree.
  ↻ on the page sends `refreshUsage` with a request id and the host answers `usageResult`
  with the same id (throttled or error flags included); the page keeps the button spinning
  and disabled until that reply or a 45 s watchdog, and only a reply carrying its own id ends
  the busy state.
- **Account**: `probeAccount()` runs `claude auth status --json` in parallel with the usage
  probe (same stripped environment and cwd, its own 15 s timeout with the same process-tree
  kill) and keeps `loggedIn`, `authMethod`, `apiProvider`, `email`, `orgName` and
  `subscriptionType` as `account` in the same `usage-cli.json` record. A failed account
  probe (an older CLI answers `error: unknown command 'auth'`) keeps the previous `account`
  and carries the reason as `accountError`; it never changes the usage `state`. The page
  shows the email in the strip head and the rest on hover; the host logs an `accountError`
  once per change.
- **Unseen**: each process remembers the registry's `statusUpdatedAt` per session. When an
  idle row shows a newer value than the one last seen (an answer ended, even in a turn
  shorter than a poll interval), `noteAnswer()` writes `%LOCALAPPDATA%\SessionBoard\unseen\<id>.json`
  with that time; the time comes from the registry, so every window writes the same value
  and a slow window cannot bring back a flag the user already cleared. Opening the session
  from the board (the host's `openSession()`, the `seen` message, `/api/focus` and
  `/api/seen`) writes `seen\<id>.json` with the current time. A row is `unseen` while it is
  idle and its unseen time is newer than its seen time; a session first observed idle is never
  flagged, and a new prompt makes it busy, so the flag only returns with the next answer.
  Markers older than two weeks are dropped on read. The page shows those rows with the
  unseen status inside their window's section, counts them on its badge, and flips the flag
  at once on a click.
- **Ended and archived sessions**: each board writes its window's first workspace folder into
  its heartbeat (`root`). Claude Code (2.1.322, 2.1.323) builds its Local list from the root's
  folder only (`sessionListOptions()` passes `includeWorktrees: false`; `candidateProjectDirs`
  with the worktrees only serves single-session lookups), plus the folder of the root's real
  path, and hides programmatic sessions: an `entrypoint` of `sdk-cli`, `sdk-ts` or `sdk-py`
  (head, else tail) or a `sessionKind` of `daemon` or `daemon-worker`, unless
  `claudeCode.claudeProcessWrapper` is set. `listedSessions()` (core.cjs) follows that: every
  fresh heartbeat becomes those folder keys (`projectFolderName()`: every character outside
  `[A-Za-z0-9]` becomes `-`; compared case-insensitively on Windows), and each transcript there
  is sorted once: running, programmatic or without a user message is skipped; archived in
  Claude Code, on the board or stowed goes to `archived` (only asked for with "all", so the
  other modes read no extra heads); the rest to `ended`. The snapshot carries them as `ended`
  and `archivedEnded`; badges, counts and notifications read `sessions` only. A folder two
  heartbeats share goes to the lower window id, and an id in two places shows once, from its
  newest file. The host passes the wrapper setting as `snapshot({ includeProgrammatic })`; the
  browser server has no VS Code settings and always leaves them out. Until Claude Code's archive
  has been read once (`readClaudeArchived().known`), the snapshot lists no ended rows, since
  every archived session would look ended. The header switch "auto | running | all" lives in
  `show.json` as `{ show, v: 2 }` (`setShowMode()`), with `open` stored for auto: that is the
  format boards of 0.11.3 and 0.12.0 read and write, so a window still on one of them shares
  the switch with a newer window in both directions. A file without `v` is from 0.11.2, whose
  "all" reads as auto. Archive on an ended row is `archivePast()`: the archive marker, then
  `stowTranscript()`. Typing in the search box filters the sections and, after 400 ms without a
  key, runs the title search (`startSearch(false)`); Enter runs `startSearch(state.searchText)`:
  titles, and content only while the content switch (`#qText`, Alt+C in the box) is on. The
  switch is page state, off at every load; `setSearchText()` searches the query in the box again
  when it turns. The results heading names what was read: "in titles", or "in titles and text"
  (titles only when ripgrep is missing).
- **Ids copy on click**: the short name on a row (`shortName()`, else the first 8 characters of
  the id), and every value in the details fold (Details in the row's menu, `detailsHtml()`),
  are `copyval` buttons; the page sends `copyText` to the host or uses
  `navigator.clipboard` on the browser page. The resume command is copied only where a click
  cannot open the session (no mapped window, the browser page, a folder that is not open).
- **Sections and Muted**: the page groups live rows with `groupSessions()` (index.html):
  one section per `window.id` (`Elsewhere` for rows without one), this window first
  (`thisWindowId`, set by the host from `windowIdForExthost(process.pid)`), then by waiting
  and unseen rows and label. A press on a row's own Mute or Archive changes those counts, so
  `holdOrder()` keeps the order last drawn while the pointer stays on that row, 3 s at most: a
  second press lands on the same row. A section that appears meanwhile, this window's too, comes
  after the held ones. `groupBlocks()` sorts the groups into the ones above the sections (a
  session of `thisWindowId` in `sessions` or `ended` that is not put away, or no member at all)
  and the ones below; it reads the snapshot and not the drawn rows, so the switch and the typed
  filter move no group, and it counts a move made on the page before the next snapshot does.
  Without a `thisWindowId` (the browser page) all are on top. A section's label is the workspace name the board in that
  window writes into its heartbeat (`writeHeartbeat(pid, id, vscode.workspace.name, focused)`,
  read back with `heartbeatNames()`), else the most common folder name of its sessions. The
  bell writes `%LOCALAPPDATA%\SessionBoard\muted\<id>.json` (`muteSession()`; existence is the
  flag, the content is never parsed, so a half-written file seen by another window is never
  deleted); Unmute unlinks it. `readMuted()` first renames any 0.10.0 marker from
  `blinded\` into `muted\` (one atomic rename each, so a racing window cannot bring back a mute
  removed meanwhile). `snapshot()` sets `muted` on every row and drops a marker whose session is
  neither live nor has a transcript under either root (`pruneDead()`), so a mute lasts as long
  as a resume is possible. A muted row stays in its section, dimmed, with a chip; the page
  holds a click in `state.pendingMute` until a snapshot agrees (10 s at most) and leaves muted
  rows out of the section badge, the counts line, the title and the browser notification; the
  host leaves them out of the activity-bar badge and the notifier. A typed filter shows every
  match in place, sections unfolded.
- **Notifications**: `notify.cjs` (no vscode import; the host injects focus, toasts, settings and
  the core calls) sees every snapshot. Events: a row that starts waiting (keyed by its
  `statusUpdatedAt`) and a known row whose `unseenAt` moved (the time `noteAnswer()` wrote into
  the unseen marker, so every window keys one answer the same way). A focused window shows a
  VS Code toast. Otherwise `focusedPeerAt()` reads the heartbeats: a focused window that wrote
  after the event has seen it; an older focused record keeps the event pending up to 60 s (that
  window may have died); with no focused window, `claimNotice(id, kind, at)` creates
  `notices\<id>.<kind>.<at>` exclusively and the window that wins calls `showSystemToast()`:
  one `powershell.exe -EncodedCommand` per batch whose script holds the toast XML only as
  base64 (session text never becomes PowerShell source), shown under PowerShell's
  AppUserModelID, with the session's `openUri()` as a protocol launch. A failed batch releases
  its claims and is retried once, then reported once. `SB_TOAST_LOG` writes the script to a file
  instead of spawning (tests).
- **Order and locks**: `titleFromTranscript()` returns `lastMessageAt`, the time of the last
  tail line whose top-level type is user or assistant (`lastMessageAt()`, the rule Claude
  Code's own list uses; one more read of 4 MB when the 256 KB tail holds no whole message
  line, else the file time stands in). `snapshot()` puts `activityAt` on every running and
  ended row and `workingSince` on a busy row (the registry's `statusUpdatedAt`, the moment it
  turned busy). `searchSessions()` ranks its hits by file time and puts the same `activityAt`
  on the 50 rows it shows, so a session reads the same in a section and in the results. The
  page orders a section with `byActivity()`: working rows on top by `workingSince`, the rest
  by `activityAt`, newest first. Claude Code's webview gives one `Date.now()` to every running
  session on each state update, so its working sessions share the newest time; among several
  working sessions the board's order can differ from it. (Read in the webview bundle of
  Claude Code 2.1.328; 2.1.332 still sorts its list by that time.)
  A lock is `locks\<id>.json` = `{ slot, at, group }`, written tmp then rename; `group` names the
  group the place counts in and is absent for a window section (records of 0.13.0 have none).
  `setLocks({ set, move, clear, within })` checks the whole request before the first write;
  `move` changes a slot only where a lock exists, so a page with an old snapshot cannot bring
  back a lock another window cleared. `within` is the container of every entry (a group id, or
  null for the window section): `set` is refused unless the session is in it at write time,
  `move` and `clear` touch only a lock of it. Without `within` (calls inside core) there is no
  such check. `checkLocks()` is the check alone, for the groups store. `reconcileLocks()` in `snapshot()` drops the lock of a session
  archived on the board or in Claude Code (when its archive was read: not before the first
  read and not while a read fails, since the ids are then those of an earlier read) and of one that
  is not running and has no transcript left (`transcriptGone()`, not the minute-old index).
  The page builds one placed list per section in `groupSessions()`: `placeRows()` puts the
  locked rows at their slots and the others around them, on the rows the switch shows, so a
  row locked third is third on screen in running and in auto. A typed filter only hides
  rows; archived rows that show in a section follow the placed rows, without a grip. A lock
  counts only in its own container (`slotOf()` compares `lockGroup` with the row's group).
  Lock in place in the menu, a drop on the grip (HTML5 drag and drop on the grip only) and Alt+Up/Down end in
  `sendLocks()`: `set` for the card, `move` for the other locked cards of the section whose
  place changed, held in `state.pendingLocks` under a `seq` until a snapshot agrees or 10 s
  pass, sent as `locks` to the host (reply `locksResult { ok, seq }`) or as
  `POST /api/locks`. A locked card that a drop leaves where it is keeps its slot, which may
  lie past the end of the list shown and mean a place in a longer one (the same section with
  the switch on auto); only when the cards would then not come out as dropped (`applyDrop()`
  asks `placeRows()` with the slots it is about to write) does every lock of the section get
  the place it has. The browser page sends its lock requests one after the other, in the
  order of the clicks: two requests on two connections can reach the server in either order.
  A change that waits to be sent holds on the page until it leaves, and its 10 s count from
  then. A request gets 30 s for its answer (`LOCK_REPLY_MS`); without one it is aborted and
  has failed like any other, and so has every change that waited behind it: what the server
  holds is not known then, so they are not sent, and the cards show what the next snapshot
  says. `setLocks()` stores every id in lower case, the way Claude Code writes them.
  A `move` for a lock that another window cleared a moment ago writes nothing, and the page
  that sent it shows that card at the moved place until its hold ends, 10 s at most.
  A lock belongs to the session: in another window's section it sits at
  the same place number. Two windows changing locks at once settle on the last write; there is
  no lock between processes, so a move in one window and an unlock of the same card in another
  within the same millisecond can leave that card locked (unlock it again). A board archive
  removes the session's lock at once (`archiveSession()`). A render hands the keyboard focus to
  the replacement of the control that held it (`focusedInRow()`, `restoreFocus()`), so a
  focused lock button or card stays usable across the polls. Controls that share an action in
  one row (the copy buttons) each carry a `data-key`: the focus follows that key, not the
  position, because the agent name before the id comes and goes. A pending lock change ends on an
  agreeing snapshot only after its own reply came (`acked`): a snapshot from before the write
  can agree by chance, as after lock then unlock.
  `order\` and `sort.json` of 0.10.0 to 0.12.0 stay on disk and are never read.
- **Groups**: `groups.cjs` keeps `groups\<id>.json` = `{ id, name, order, folded, at }` and
  `members\<sessionId>.json` = `{ group, at }` (tmp then rename) and is their only writer; a
  move that carries a lock, or clears the old one, goes through `setLocks()`. `setGroups()`
  takes one op per request (`create` with an optional `assign`, `rename`, `fold`, `order`,
  `delete`, `move` with an optional `lock`) and checks it whole before the first write: ids
  are UUIDs, a name is 1 to 60 characters after trim without control or format characters, at
  most 50 groups, a move or an assign only into a group whose file exists at write time.
  Refusals carry `code: 'invalid'` (400), a check that could not be made `code: 'retry'` (503),
  and a failure after a first write `partial: true` with what was written in the message;
  nothing is rolled back, the page takes the next snapshot as the truth. `delete` removes the
  group file only: member files and locks naming it stay, and readers treat a missing group
  as none (cleaning them could unlink a membership another window just wrote). A session's
  group is the one its member file names when that group file exists and was read. A group
  file that does not parse is skipped, logged once on stderr and kept; a folder that cannot be
  read keeps the last good result and reconcile deletes nothing on it. A member file goes only
  with its session (not running, no transcript, so an archived session keeps its group) or by
  a move out of the group. `snapshot()` adds `groups` (sorted, with `members`, the member
  files naming each) and `groupId`, `lockGroup` on the running, ended and archived rows.
  The page builds the groups first (`groupsShown()`: the snapshot's with this page's changes
  on top; `groupOf()`), then the window sections from the rows in no group. Every gesture goes
  through `sendGroups()`: overlays in `pendingGroups`, `pendingMembers` and `pendingLocks`
  under one `seq`, shown at once, sent as `groups` (reply `groupsResult { ok, seq, message }`)
  or `POST /api/groups` on the lock queue. `settleOverlays()` is the one lifecycle of the three:
  ok marks the entries, a snapshot that agrees ends them; not ok drops them, says why under the
  group's head and in the notice, asks for a snapshot, and brings a refused name back into its
  field (`state.editSent` holds every `seq` of one Enter: the `move` and the `rename` of a create
  that is tried again). The name field lives in `state.edit` and every key writes its text and selection
  there, so a poll's render draws it back. Two windows that change one group at the same
  moment settle on the last write; a 0.13.0 window ignores groups and shows grouped rows in
  their window sections, and its `move` rewrites a group lock as a window lock: run one build
  in every window.
  A drag (index.html `dropTarget()`): a row of the same list goes through `applyDrop()`; a row
  of another group, or of the dragged row's own window section, through `dropInto()`, one
  `move` with `lock: { slot, move }` that `planDrop()` computes for the target list (the same
  plan `applyDrop()` uses); a group's head, or the own window section's head, through
  `moveToGroup()`. Render waits for the drag to end, so `homeDropsHtml()` draws a hidden
  stand-in for every window whose rows are all grouped, and dragstart only sets classes
  (`body.dragging` shows the group heads a filter hides, `.home-drop.show` the stand-in).
- **The row and its menu**: `rowHtml()` draws one line per session; `lightOf()` picks the
  light (the shape and colour per state are CSS), `statusLine()` the words and since when for
  the tooltip, the hidden span the row's `aria-describedby` points at, and the details. The
  menu is one element outside the lists (`#menu`), so a render leaves it and its focused item
  alone; `menuItems()` lists what a row offers, `groupMenuItems()` and `groupDrillItems()` the
  rest, and `runMenuItem()` asks again before it runs one: an item that no longer applies does
  nothing and says so. `runAction()` is the one switch of the row actions. The confirm of End
  and Archive (`confirmLive()`) waits while its button has the focus (`held`) and is cancelled
  by Escape, Tab or a press elsewhere. A pointer press holds the poll's render
  (`state.pressing`, at most 2 s) until its click ran: a render between press and release
  replaced the button under the pointer and the click was lost. ⋯ is transparent, not hidden,
  until its row is pointed at or focused, so `restoreFocus()` can give it the focus back.
- **Kept cards**: a session is a child of its window's extension host and ends with it, so
  under "running" a restart of VS Code or of its extensions used to empty the window's
  section. Each host lifetime has a name, `run` (a random id per activation; a pid cannot
  name a lifetime, pids come around again), which it writes into its heartbeat and into
  `kept\<id>.json = { root, run, at, startedAt }` for every running session of its window
  that is not archived (`createKeptTracker()` in `core.cjs`, called from `keepCards()` after
  every poll that is not stale and never once the provider has stopped). `root` is the folder
  key of the real path of the window's first workspace folder, so a junction and its target
  are one folder; `startedAt` is the start of the session's process, left out when the CLI
  gives none. A session that ends while its window lives loses its record after 60 s
  (`KEPT_GRACE_MS`): at shutdown the board may see the sessions go a moment before its own
  host dies, and removing at once would delete the records the restart needs. The 60 s count
  from the first poll that sees the session gone, so polls that fail in between (a CLI that
  does not answer) do not use them up.
  `listedSessions()` sets `kept: true` on an ended row when the session's record names one of
  the row's window's folder keys and a lifetime that is not alive; alive means a fresh
  heartbeat carries that `run` and its process lives (`aliveRuns()`, `hostAlive()`). It adds
  no row and moves none, so auto and all list what they listed before, and a heartbeat of a
  dead process owns no folder any more. The page's `endedRows()` returns the kept rows under
  "running" and every ended row otherwise. `reconcileKept()` in `snapshot()` drops a record
  with an archive (on the board at once, in `archiveSession()`), with a transcript that is
  gone, and when the session runs again in a process younger than the record while the
  record's lifetime is dead (resumed in a terminal or in a window on an older board: the card
  is spent). ✕ on the board drops the record at once (`endSession()`, `forgetKept()`), with
  one exception: the record of a process that started later than the one the end was aimed
  at (the row this board last saw) is left, since the session ran again, before the end was
  asked for or while it ran. The two starts decide, not the time of a write or of the
  request: a window that sees the session for the first time while the end runs writes a
  record for the very process being ended. Without a start of the aimed process (no row any
  more, or an older CLI) the time the end was asked for stands in for it: a process started
  after that is a later one in any case. A record without a start time goes. A record that
  cannot be read at that moment stays, and so does one whose removal fails; either is named
  in the end result (`keptError`) and logged. No lock between windows here
  either: a record another window writes between the end's read and its removal goes too.
  Whenever a record is taken from a session that runs on, its window's tracker, which reads
  the folder at every poll, writes it again at its next one.
  In the tracker a record that could not be removed is tried again on the next poll, and a
  row whose process is gone by the time the tracker reads it gets no record. A session the
  tracker has seen in its window keeps its record while nothing says where it runs (a poll
  whose window lookup failed), as long as it is the same process: the wait starts when the
  session is gone, shows in another window, or runs as another process without a window
  (resumed in a terminal). A session that runs again in a newer process within the same lifetime gets
  a fresh record, so `reconcileKept()` does not take that process for a resume elsewhere once
  the host is gone. A record or a lock that cannot be read at a poll is left out of that poll
  and left on disk (`readMarkers()`): a failed read is no reason to delete it. The tracker
  looks at such a record again at its next poll before it lets go of its clean-up. A record
  that cannot be written costs that one card: the other sessions and the clean-up are still
  done, and the failure is logged once. Limits: a
  session that ends on its own, or whose tab is closed, less than 60 s before its window
  closes comes back once. So does a kept session resumed and ended in a terminal while no
  board of this version ran, or whose record could not be removed while it ran there
  (`reconcileKept()` tries again only as long as that session runs). A host that lingers over
  60 s in a stalled shutdown while it still polls loses its records; a session without a
  window, a window without a folder and a session started with a working directory outside
  its window's folder are not kept. A wrong verdict
  on "alive" heals by itself: the old pid handed out again while the old heartbeat is still
  fresh delays the cards by up to 45 s, and a live host whose heartbeat went stale shows a
  session that ended in it under a minute ago as kept until its next heartbeat, and only
  where another window owns the same folder.
- **Recycle context**: `recycle-hook.cjs` runs as a Claude Code hook and owns the records under
  `DATA_DIR\recycle`; its header has the files and the phases. `recycle.cjs` requires it, and
  `core.cjs` holds one instance: `snapshot()` calls `sweep()` and sets `recycle` on every live
  row (`{ blocked, phase, reason }`) and on the snapshot (`{ on }`), null off Windows. The page
  draws only that and has no rules of its own. The host asks before the first use and follows the
  requests of its own window (`followRecycles()`).
  - The click reaches an idle session through `FileChanged` on its request file, which a hook
    names in `watchPaths`. Claude Code drops that list when the session changes its folder (seen on
    2.1.355: after a `cd` an idle session took no request within 15 s, with `CwdChanged` naming the
    file again it took one in 1.3 s), so both `SessionStart` and `CwdChanged` answer with it. A
    busy session does not need the watch: `Stop` takes the request at the end of its turn.
  - `listening\<id>.json` carries the hook's version. A mark of version 1, which had no
    `CwdChanged`, counts as none, and `blockedFor()` then offers a recycle only while the session
    works. `state().on` needs the five events of 0.15.0; `refreshHook()` adds a missing
    `CwdChanged` when the board starts, after the hook file, so no window runs the event with an
    old hook. While that has not worked (`registered().complete` is false) an idle session is
    refused whatever its mark says; the Turn On command tries it again. `register()` removes the
    marks, since a session may have changed its folder while the event was missing.
  - `autoCompactWindow` is read once, at a session's start. The variable
    `CLAUDE_CODE_AUTO_COMPACT_WINDOW` in the `env` of the project's `settings.local.json`
    reaches running sessions within about a second; taking it out does not undo it, `auto` or an
    empty value does (seen on 2.1.347 and 2.1.348). That file counts only in the project folder
    (`CLAUDE_PROJECT_DIR`), not in the folder a session has moved to.
  - The limit is low from the Stop hook's write to `PreCompact`, about 2 s. `ConfigChange`
    blocks the reload in the other sessions of the folder and `PreCompact` blocks an automatic
    compact on our limit; both block when they cannot read. Every other hook error ends with
    exit 0 and a line in `recycle\hook.log`.
  - One lock per project folder, from the low limit until the key is out again. A lock whose
    process is gone, or older than 3 minutes, is cleaned by the board's poll and by the next
    session that starts in the folder, so it does not depend on the board. Every step that reads
    and then writes a lock runs alone per folder (`exclusively()`).
  - The board's poll fails a request only while the file still holds the phase it read
    (`setPhase(..., unchanged)`): the hook may have moved it on in between, and the hook's write
    always wins, as it may have lowered a limit by then.
  - `requestOf()` answers null for a file a poll could not read as for a missing one; only
    `requestGone()` (no file) ends a window's following, so a busy file costs one poll, not the
    result. The checkpoint says the changes are unknown when `git status` gives no answer.
  - The registered hook is a copy in `DATA_DIR\recycle\hook.cjs`, because the extension's folder
    name changes with every version. Raise `HOOK_VERSION` when the hook changes: a board only
    replaces a copy of the same or a lower version.
- **Titles**: the board keeps none of its own (0.10.x boards wrote `titles\<id>.json`; it is
  no longer read and is left on disk). ✎ sends `retitle`; `suggestTitle()` collects the last six prompts and the
  newest answer with `transcriptExcerpt()`, which reads the transcript from its end in 1 MB
  steps until it has them (a long tool run can push the last prompt megabytes back; after
  16 MB without a prompt it gives up) and skips injected `isMeta` lines, text starting with
  `<`, tool results and thinking. It then runs
  `claude -p --model haiku --output-format text --no-session-persistence --tools "" --settings
  <file> --disable-slash-commands --strict-mcp-config --mcp-config <file>` with the
  instruction and the excerpt on stdin, keeps the last non-empty stdout line (settings
  warnings come first) unquoted and without a trailing period. Outcomes: `invalid`,
  `no-transcript`, `timeout` (90 s, process tree killed), `failed`, `empty`. The host then
  routes by whether the session runs in a VS Code window: if it does, `handToClaude()` puts the
  suggestion on the clipboard and opens `claude-vscode.renameSessionTab` on the revealed
  session (here, or through `vscode://<board>/rename?session=&windowId=` when the board in the
  owning window reports version 0.11.0 or newer in its heartbeat), because a running CLI
  writes its own `custom-title` after every answer and only Claude Code's rename tells it.
  Otherwise an input box prefilled with the suggestion; Enter calls `renameSession()`, which
  appends `{"type":"custom-title","sessionId","customTitle"}` to the transcript (what Claude
  Code's rename appends; a resumed CLI reads it and writes it on) and then writes the sidecar
  (tmp then rename). It answers `claude-owned` for a session running in a window or in a
  terminal whose registry record says `nameSource: "user"`.

- **Steps**: ≡ sends `steps`; the host opens one webview panel per session as a tab in the
  editor group in use (`ViewColumn.Active`, so the editor area is not split;
  `retainContextWhenHidden`, not restored after a reload) on `steps.html` and passes every
  page message to `createStepsService().handle()`, whose pushes go back through
  `subscribe()`. `server.cjs` mounts the same service behind `POST /api/steps` (JSON body,
  64 KB, the one route that parses a body) and `GET /api/steps/poll?session=&after=<seq>`.
  A browser tab cannot say that it closed, so `server.cjs` knows a viewer by its requests
  and releases it after ten 30 s ticks without one (ticks, not the clock, so a machine that
  slept does not wake to released tabs). Only an `open` starts a viewer; the next poll of a
  released tab, or its next request that reads the transcript, answers `expired`, and the
  page opens the session again, keeping the reader's place. In a browser the open reply and
  the pushes travel on requests of their own, and the queue a page polls from zero may hold
  pushes from before it opened (a second tab, a reload). The page keeps to the newest
  state by two rules in `onPush`: a push that arrives while an open is on its way waits and
  is applied after the reply, and a push numbered at or below the reply's `pushSeq` (how
  far the queue had come when the open came in, set by `server.cjs`) is left out.
  - Reader (`steps.cjs`, no `vscode`): `createStepIndex(file)` reads the transcript from its
    end, the last 2 MB first and then 1 MB chunks with a `setImmediate` between them, always
    whole lines. Per tree line (`user`, `assistant`, `system`, `attachment` with a `uuid`) it
    keeps a small node (parent ids, offset, length) and the step records that line gives,
    worked out once while the parsed line is in hand; texts and tool results stay on disk
    and are read by offset when the page asks (`body()`), a tool result through the offset
    of the line that carries it. The tip is the newest non-sidechain node in file order;
    the path runs back through `parentUuid` and, across a compaction, `logicalParentUuid`.
    `poll()` reads what the file gained; a changed file identity or a smaller size starts a
    new generation and a body asked for with an old one answers `stale`. A poll also names
    the steps already on the path whose result came in with it (`updated`): the answer to
    a question, a plan's approval, a tool's output, a subagent's report. `fullText()` is a
    step's whole text, past the 200 KB at which `body()` cuts.
  - Step kinds: `you` (also a message typed mid-turn, stored as a `queued_command`
    attachment with a human origin), `text`, `update` (a `thinking` block that has text: the
    reworded short line the chat showed between tool calls), `reasoning` (an empty
    `thinking` block), `tool`, `subagent`, `question`, `plan`, `compaction`, `error`,
    `interrupted`, `other` (a kind the reader does not know).
  - `buildSections()` cuts the steps where the owner said something: section kinds `lead`,
    `you`, `question` (an answered one), `approve`. Rows are `text`, `update`, `question`,
    `plan`, `error`, `compaction`, `interrupted` and `work` (a run of `tool`, `reasoning`,
    `subagent` and `other` steps, named by id). A section carries its active time, tool calls
    and files changed; the strip carries the totals. Active time is the sum of the gaps
    between consecutive steps, each counted up to 10 minutes.
  - Service: `open` answers after the tail pass with `indexing: true`; the rest arrives as
    `stepsProgress` pushes, at most one per 500 ms, the last with `done: true`. While a viewer
    is open a timer polls the file once a second and pushes `stepsChanged`, also for a
    result that adds no step. Every push carries the generation of its steps and the ids of
    the updated ones; the page drops the bodies it holds for those, and all of them on a
    new generation, and reads them again. A section list
    names steps by id only, so every push carries the compact records (kind, time, preview,
    title) of the steps it adds; the page draws rows and Work lines from those and asks for
    texts in batches (`bodies`) for the sections in view. The index lives while a viewer
    is subscribed.
  - Search: `rg --byte-offset --only-matching --fixed-strings --ignore-case` with the query
    and its JSON-escaped form (never `--json`: one stored line can run to megabytes); the
    offset of a hit names every step whose text comes from that line (`sourceRanges()`: the
    step's own line, the line of its result, the line a subagent's report came in), found
    by bisection over the sorted offsets; candidates are confirmed against the text the
    page shows, 500 at most. Without ripgrep the same scan runs in Node over the bytes of
    the file, one line at a time, so memory stays at one line and offsets stay byte
    offsets. Notes are searched too. A ripgrep run that fails or stops at its output limit
    is not taken for the whole answer: the Node scan runs instead. A candidate whose body is
    cut at 200 KB is confirmed against its whole text. Each viewer has one search running
    (`viewerId`): a new query replaces that viewer's own search, not the search of another
    tab on the same session.
  - Following: one poll at a time per session (`s.polling`), and what a poll finds is
    dropped when its viewer closed or its index was replaced while it ran. A transcript
    that moved (a session stowed or brought back) is not "gone": the service asks
    `resolveTranscript` again, tells the viewer `moved` once, and the page opens the
    session again, which builds the index on the file where it is now. Both hosts resolve
    with `core.transcriptOf`: the path of the filename index only while that file is there,
    else a look at the two roots, since the index is up to a minute old and only the
    process that moves a transcript reads it anew. An indexing pass tells the viewers of
    its own index only (`s.index === idx`): one whose transcript moved away ends without a
    word and leaves the indexing of the new index alone. With each tick the
    service also looks at the notes of the session and tells the viewers when they differ
    from what it told last, so a note kept in another window shows up here; the same look
    is taken when a further viewer opens the session, whose reply would otherwise be the
    only one to carry the change. During the
    backward pass a progress push is followed by a pause of twenty times what it took to
    build (`PROGRESS_COST_FACTOR`), which keeps the pushes rare on a very large transcript.
  - Page (`steps.html`): text is inserted as text nodes; the Markdown renderer builds DOM
    nodes and there is no `innerHTML` assignment. Both hosts serve it with a CSP whose
    script source is a per-response nonce. Only the sections around the anchor hold their
    rows: about 400 rows (`ROW_BUDGET`), never fewer than three sections and never more
    than 60 on each side; two spacers of estimated height stand for the rest. Rows and
    heights are counted as the view in use draws them (`drawnBody`: under Decisions a
    section is its opening message, its questions and its plans). Scrolling
    toward a spacer draws the window anew around the section at the top of the viewport
    and holds that row where it was; a jump into a spacer draws the window around the
    section that place names. The mark on the current hit or note is state
    (`curHitStep`), drawn after every redraw. A jump to a hit or a note that the view in
    use does not draw goes to the whole story; a note whose step left the path has a row
    under Notes only (with the id a row of that step would have), so a jump to it goes
    there. Which texts to fetch is decided by bounding boxes against
    the reader's, never by `offsetTop` (that is relative to the row). A text cut at 200 KB
    is opened in full by naming its step: `openText` with a `stepId`, which the host reads
    through `fullText`. An open note box keeps its draft in the page state, because every
    push redraws the reader.
  - Export: both formats are built in the page, from the sections of the view in use
    (`visibleSections`, `drawnBody`), so an export holds what the view shows, in the same
    words, the notes off the current path of the Notes view included. The view (lens, Tool
    calls, opened Work lines) is taken once when the export starts (`exportView`) and put
    in place of the state only while the export picks its sections and builds
    (`withExportState`), so a switch of the tab while the texts are read changes nothing.
    A transcript that is still being indexed is not exported. The page reads the bodies it
    needs in batches with `bodies` and `forExport` (every text whole, a tool call without
    its result; `exportBody` in `steps.cjs`) into a map of its own, which stands in for
    `state.bodies` while it builds, so the reader keeps the cut texts it shows. A message
    of yours goes into that map without the `pasted_content` tags around a paste
    (`withoutPasteTags`). The report of a subagent is the result of a call: an export
    writes it only where the view lists what the Work line ran or the report was opened
    (`reportShown`; `state.buildingExport` is true only inside `withExportState`, unlike
    `state.exporting`, which spans the whole run and its waits). The
    Markdown is written by `buildExportMarkdown`; headings inside a text are made smaller,
    except inside a code fence, which only its own marker closes. The PDF starts as a page:
    `buildExportPage` runs every section through the row builders the reader uses and
    serialises the result with the page's own style sheet (`html.export` rules: light
    colours, nothing folded, nothing scrolls), without buttons and without script. The
    sheet is taken by its id (`pageStyle`): in a VS Code webview the first style sheet of
    the document is one VS Code puts there, and the page suite's webview route puts an
    excerpt of it in front for that reason. On
    paper each kind of row has a colour of its own (a filled chip, a tint, an edge; the
    `--claude`, `--work` and `*-tint` values exist only under `html.export`), and
    `print-color-adjust: exact` keeps them when a print dialog would drop backgrounds. In VS
    Code the page sends `exportSave` with the content; the host asks where to save
    (`showSaveDialog`), writes Markdown as it is, and prints a PDF through `pdf.cjs`:
    the page is sealed with a content policy that lets nothing run or load, written to a
    temp folder and printed by a headless Chrome, Edge or Chromium on a profile of its
    own (`findBrowser`, `SESSION_BOARD_BROWSER` to name one); the PDF is copied to its
    place only when it starts and ends as one. The host looks for the browser before it
    asks where to save: without one the dialog asks for an `.html` file and says why, the
    sealed page is saved there and opened in the default browser. The only file an export
    writes is the one the dialog named. A browser needs no
    host for this: it downloads the Markdown and prints the page from a window of its own
    (the 64 KB limit of `POST /api/steps` would not take the content anyway).
  - Links: the page sends `openLink` with a kind. `http` and `https` go to `openExternal`.
    A path is transcript text, not something the user typed: it is resolved against the
    session's folder, must then be a drive-letter path on Windows (one leading slash
    elsewhere), is refused and copied when it is a network or device path, asks first when
    it lies outside the session's folder, the workspace folders and the home folder, and
    is then revealed (folder), previewed (Markdown) or opened in the editor. Nothing is run.
  - Notes (`notes.cjs`): `notes\<sessionId>\<noteId>.json` = `{ id, stepId, at, text }`, tmp
    then rename, 16 KB at most; a send is recorded as `<noteId>.sent.<at>-<random>.json`, so
    two windows never rewrite one list. An edit is last writer wins and writes only while
    the note file exists. A delete writes `<noteId>.deleted` first, before it looks at the
    folder or removes a file, and an edit or a send record that finds that mark after its
    own write removes what it wrote, so a delete in between never brings a note back and an
    edit never reports a note the delete then takes. Notes go when the transcript is gone
    from both roots: `snapshot()` prunes them, after `transcriptGone()` has looked at the
    disk itself, because the filename index is up to a minute old and a root or a project
    folder that cannot be read proves nothing (only "no such file" counts as gone;
    `pruneDead` does nothing without that check). A step can hold more than one note (two
    windows each kept one): the page's box edits the first and shows the others under it. The last step in view is kept in `steps-seen\<id>.json`.
  - Send to session: the text is `About your step at <HH:MM> ("<first 120 chars>"): <note>`
    and always goes to the clipboard. In the owning window `revealHere(sessionId, prompt)`
    passes it as the second argument of `claude-vscode.editor.open`, which fills the chat
    input from Claude Code 2.1.322 on (`STEER_MIN_CLAUDE_VERSION`); the call without a prompt
    keeps its six arguments. For another window the sender writes a one-shot claim
    `steers\<claimId>.json` and opens `vscode://<board>/steer?session=&windowId=&note=<claimId>`;
    the owning board (0.12.0 or newer, by its heartbeat) takes the claim when it is younger
    than 30 s and deletes it, so the text never rides in a URL and a replayed URI does
    nothing. It then writes `steers\<claimId>.ack` with whether the text reached its chat
    box; the sender waits up to 8 s (`waitSteerAck()`) and marks the note as sent only on a
    yes. `revealHere()` answers `'without-prompt'` when only `primaryEditor.open` worked,
    which takes no text, and that is not a sent note either. An ended session has no
    process and is placed by the window its row names. Everything else (older Claude Code,
    a terminal session, an old board, the browser page) is clipboard plus the existing
    open.

## Where a change goes

- To show something new on a row, enrich the row in `snapshot()` (core.cjs), render it in
  `render()` (index.html), and assert it in the page suite with a scripted snapshot. Rows are
  plain objects that cross `postMessage` and HTTP unchanged, so keep them JSON.
- A new action on a row needs a message `type` in `onMessage()` (extension.js), a route in
  `server.cjs`, and the page's `send()`/`api()` pair. The host answers with a `<name>Result`
  message that carries the session id or request id the page used, so a late or foreign reply
  never changes the page's state; the ↻ lifecycle comment in index.html shows the pattern.
- Something new in the Steps tab: a new step kind starts in `stepSpecsOf()` (steps.cjs), is
  placed by `buildSections()` and drawn in `steps.html`; a new action is a message type in
  `steps-service.cjs`, which both hosts already route. Check it once in the page suite with
  `fake.service` set to the real service: scripted replies alone let the page and the reader
  drift apart.
- The usage strip is `parseUsageResponse()`, `parseAuthStatus()` and `usageState()` in
  core.cjs plus `renderUsage()` in index.html; each new reply shape gets a shim mode.
- Anything that reads Claude Code's files or CLI output reads undocumented internals. Validate
  the shape, keep the last good data when a probe fails, and say "shape changed" in the UI
  instead of guessing. The board reads no credentials and sends nothing anywhere; keep it
  that way.
- Platform-specific code goes behind `IS_WINDOWS`, with the "copy the resume command"
  fallback the other platforms get today.

## Conventions

- Plain language in the UI, the docs and the changelog; name the file, the command and the
  user-visible effect.
- `extension/CHANGELOG.md` gets one line per user-visible change under the next version;
  `extension/README.md` changes with the behaviour it describes. Screenshots come from
  `tools/screenshot.cjs` with its example data, never from a real board.
- Say in plain text that the board works with Claude Code, but do not use the Claude Code or
  Anthropic names or logos as part of a product name or logo (Anthropic's rule for third
  parties). The name "Session Board" and the description follow that.
- `publisher`, `name` and `displayName` in `extension/package.json` identify the Marketplace
  listing and the extension id the heartbeat files and the cross-window URI route carry;
  `tests/manifest.test.cjs` pins them. A fork that publishes its own listing changes the
  manifest and that test together.

## Pull requests

Branch from `main`, one topic per pull request, `npm test` green, a changelog line, and in the
description how you checked it in VS Code (VS Code and Claude Code versions) with a screenshot
for anything visible. Claude Code releases change the shapes the board reads, so say which
version you ran against.

## Releases

These are the maintainer's steps. Bump `version` in `extension/package.json`, add the `## X.Y.Z` section to
`extension/CHANGELOG.md`, commit as `Session Board X.Y.Z: <what changed>`, tag `vX.Y.Z` and
push the tag. The Release workflow (`.github/workflows/release.yml`) runs on a Windows runner:
it checks the tag against the manifest, runs `build.ps1 -NoInstall` (tests and package) and
attaches `session-board-vscode-X.Y.Z.vsix` to a GitHub Release whose notes are that changelog
section (`tools/release-notes.cjs`).

The Marketplace listing `nima-ghorbani.session-board-vscode` is published by the maintainer
from the same `.vsix` (`npx @vscode/vsce@4.0.0 publish` from `extension/`, or an upload on the
manage page); the Marketplace runs its own security checks before and after listing. A fork
publishes under its own publisher and name. Names and display names are unique across all
publishers and a removed listing's name stays reserved, so unpublish a listing you no longer
want, never remove it.
