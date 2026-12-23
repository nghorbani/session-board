# Session Board

Your Claude Code sessions at a glance, across every VS Code window: who is waiting for you,
who is working, how much context each has used, and how much of your usage limits is left.
A row's actions (Steps, Details, Rename, Move to group, Lock, Mute, Recycle context, Archive, End) are under ⋯
at the end of the row, which shows when you point at it, or under a right-click on the row.
Recycle context, Mute and Archive also show on the row itself, beside the id, when you point at it.

Every session is one line: a light for its state, its title, its short name (`cuvis-ai-8f`)
or the first 8 characters of its id, and the time. Click a row to jump to that session, and search every session on disk by title
(and by content with the content switch on). Groups of your own collect sessions from any window under a topic. Steps shows a
session's story: what it printed, asked and did, to read, search and comment on.

![Session Board in the sidebar, with example sessions](https://github.com/nghorbani/session-board/raw/HEAD/extension/media/board.png)

Session Board is an independent, unofficial tool. It is not affiliated with or endorsed by
Anthropic; it reads the local files and CLI output that Claude Code leaves on your machine.

## Prerequisites

- Windows. Listing and search run anywhere, but the window mapping and ending a session use
  `Win32_Process` and `taskkill`; on other platforms a click copies the resume command.
- The Claude Code extension, up to date. The board opens sessions through it and runs the
  Claude Code it brings along; a `claude` command on your PATH is used only when the
  extension has none, or one that is too old, does not start or crashes. In a remote window (SSH, a
  container) the board runs on your own machine, with the Claude Code installed there. Where a
  click copies `claude --resume <id>` instead of opening the session, running that needs `claude`
  on PATH.
- ripgrep (`rg`) on PATH for content search; VS Code's bundled copy is used when found.
  Title search works without it.
- For Recycle context: Node.js on the PATH and Claude Code 2.1.322 or newer.
- Tested with Claude Code 2.1.276 to 2.1.357 on VS Code 1.138. The board relies on
  undocumented Claude Code internals (`claude agents --json`, transcript line types, the
  extension's open command and URI handler), so a Claude Code release can break it; when
  the session output changes shape the board says so instead of guessing.

## What you see

- **One section per VS Code window**, named after that window's workspace (its folder, or
  the name of a multi-root workspace). The window this board runs in comes first, marked
  "this window"; the others follow by activity, and sessions started outside VS Code sit
  under **Elsewhere**. Inside a section the rows come in the order of Claude Code's own session list:
  the sessions that are working sit on top, then every other session by the time of its last
  message, yours or Claude's, newest first. A row says what it needs from you by its colour
  and its word: waiting (`permission prompt`, `input needed`, `dialog open`), working, unseen
  (the answer ended while the board was running and you have not opened the session since;
  opening it or sending a new prompt clears it) or idle. Every running session that is not
  archived stays in its section, however long it has been idle; a click on the heading folds
  the whole section.
- **Ended sessions stay until you archive them**, like Claude Code's own session list: each
  window section lists the ended sessions of its folder that are not archived (in Claude Code
  or here) in one list with the running ones, by the time of their last message, marked
  "ended", "Untitled" when they have no title. Like Claude Code, it leaves out sessions run by scripts (`claude -p`, the SDK)
  unless `claudeCode.claudeProcessWrapper` is set, and a git worktree's sessions show in a
  window opened on that worktree. The heading reads `1 + 18 ended`. A click resumes one in its
  window; Archive in its menu puts it away (the transcript moves to the board's archive, so
  Claude Code's list drops it too, and search still finds it).
- **auto | running | all**: the switch in the header picks what the sections hold, board-wide.
  auto (the default): what Claude Code lists, the running sessions and the ended ones that
  are not archived. running: the running sessions, and the ones a restart ended (next item).
  all: the archived ones too, after the others, dimmed, their status saying "archived here"
  or "archived in Claude Code"; Unarchive in the menu brings back one the board archived, and
  a click resumes any of them.
- **After a restart**: a session ends with its window, so closing VS Code or restarting its
  extensions ends every session of that window. The board remembers which sessions were
  running there. When a window is open on the same folder again, their rows are back in its
  section with a grey ring for a light, in the order of their last message and with their
  locks, also when the switch is on running. A click resumes one in place, Archive puts one
  away, and a row whose session runs again is a running row. A session you end while its window stays open leaves
  the board as before. Not kept: a session without a window, the sessions of a window without
  a folder, and a session started with a working directory outside its window's folder. A
  window that still runs an older board keeps nothing until it reloads.
- **A typed filter says so**: while the search box holds text, a line above the sections reads
  `Filter "cuvis-ai-6c": 1 of 17 sessions`, with a clear button (Esc does the same).
- **The number on a heading** counts the sessions in that section that wait for you (amber)
  or are unseen (green). It goes down as you answer or open them.
- **Each row is one line**: the light, the session's title (Claude Code's: a rename wins over
  the generated title; a session with neither shows its last prompt, else "Untitled"), marks,
  its short name and the time since its last message (since it started
  working, for a working session). **The light says the state by colour and by shape**: an
  amber diamond needs you (the row is tinted too), a green dot in a ring answered and not
  opened since (opening it or sending a new prompt clears it), a blue dot working (it pulses
  unless your system asks for less motion), a small grey dot idle, a grey ring kept after a
  restart, no light ended. Pointing at a row or at its light says the state in words and
  since when ("permission prompt · waiting 4m", "working 1m 40s", "answered 2m ago, not
  opened since"). Marks: a lock when the row keeps its place, a struck bell when it is muted,
  and a context number when the context is past the save line (amber) or at the compact line
  (red). **Pointing at a row shows how full its context is**, left of its buttons, and the
  tooltip gives the count. The short name is the one Claude Code gives a running session and other sessions
  address it by: its folder and two hex characters, such as `cuvis-ai-8f`. A long name is cut
  in its folder part, never in its last characters. An ended session, or one without a name,
  shows the first 8 characters of its id instead. **The session you are in is highlighted**:
  the row of the Claude Code tab in front (or the one you were last in, while its tab is open)
  gets the list's selection colour, as in Claude Code's own list. Claude Code labels its tabs
  with the session title, so two sessions of a window with one title highlight neither. **A click on the name copies the name, a
  click on the id the full id.** Details in the menu folds out the status,
  the full id, the agent name (the one other Claude sessions use for it, such as
  `cuvis-ai-6c`), when the session started, its process, its window, its context and its
  transcript path; a click on a value copies it. Search finds a session by its id, typed bare
  or as Claude Code shows it (`Session f8005c0d`).
- **Groups**: + group in the header starts one; type its name and press Enter (Escape drops
  it). A group takes sessions from any window: Move to group in a row's menu, or New group…
  there to start one with that row in it; or drag a row by its grip onto a group's head, or
  between a group's rows to lock it at that place, and back onto its own window section to
  take it out of its group. The groups with a session of the window you are in come first, in
  their order, above a line; an ended session counts, an archived one does not, and an empty
  group is on top too. Then come the window sections with the rows in no group, and below a
  second line the other groups. The browser page keeps every group on top. A grouped row of
  another window names that window. A group's menu (⋯ on its head, a right-click, or Shift+F10 on a focused head)
  renames it (F2 does too), moves it up or down among the groups it stands with, and deletes it: its sessions go back to their
  windows and nothing is ended or archived. Groups, their order and their folding are shared
  by every window and the browser page and survive restarts; an archived session keeps its
  group and is back in it when unarchived.
- **Muted**: a muted session stays in its place in its section, marked with a struck bell and
  dimmed, waiting or not. It raises no toast and no notification and counts nowhere: not on
  the section's number, in the counts line, the title or the activity-bar badge. The flag is
  shared by every window and the browser page, survives restarts, and lasts as long as the
  session can still be resumed.
- **Lock a row in place**: Lock in place in a row's menu keeps it at its place in its list
  (third stays third) while the others sort around it, also when you write in it; Unlock puts
  it back into the order. Drag a row by the grip that shows at its left edge when you point at
  it onto another row of the same list, or focus it and press Alt+Up or Alt+Down: it moves
  there and is locked there. A lock counts in the list it was made in: a group, or the window
  section. A locked row holds its place in whatever the switch shows. Locks are shared by every
  window and the browser page and survive restarts; a session that is archived, here or in
  Claude Code, loses its lock.
- The badge on the activity-bar icon is the number of sessions waiting on you, muted ones
  excepted.

## Notifications

- When a session starts waiting, and when a session finishes its answer, the focused VS Code
  window shows a toast with an Open button.
- When no VS Code window has focus (you are in another app), one window shows a Windows
  notification instead: "needs you" or "done". A click on it brings the session's window
  forward on that session and clears its unseen mark. Several windows never show the same
  notification twice; a burst shows three and says how many more.
- Muted sessions never notify. `sessionBoard.notifyOnDone` turns the "done" ones off,
  `sessionBoard.systemNotifications` the Windows notifications (toasts in a focused window
  stay). Windows notifications come from Windows PowerShell; if they cannot be shown, the
  board says so once and keeps the toasts.

## Actions

- **Click a row**: the session opens where you keep Claude Code (sidebar or editor tab), in
  the window that owns it, and that window comes to the front. Without a mapped window the
  resume command is copied instead.
- **Rename… renames the session in Claude Code** with a title suggested from its progress so far:
  one short haiku call over the recent prompts and the last answer (a few KB of the
  transcript, passed through your own Claude Code the way a prompt would be), hook-free
  and without tools. The board keeps no titles of its own:
  - for a session that is not running (an ended one from the search, or a terminal session
    without a name), a box prefilled with the suggestion opens; Enter writes the title where
    Claude Code keeps it (a `custom-title` line in the transcript and `custom-title.json`
    next to it), so Claude Code's sidebar and `claude --resume` show it; Escape writes nothing;
  - for a running session, the suggestion goes onto the clipboard and Claude Code's own rename
    box opens on that session (in its window, through the board running there): a running
    session's CLI writes its own name after every answer, so only Claude Code's rename sticks.
    Paste and press Enter.
  A rename made in Claude Code shows on the board with the next poll.
- **Mute** in the menu mutes the session and **Unmute** unmutes it (see Muted above). No
  confirmation; the flag changes at once.
- **Recycle context** compacts a session without losing the thread. The session stops after the
  command that runs, writes a checkpoint (goal, decisions, state, steps left), is compacted in
  the same process, reads the checkpoint back and goes on with the next step. You press
  nothing in between; the row says pausing, saving and compacting on the way. See Recycle
  context below.
- **The grip moves the row, Lock in place holds it**: drag the grip at the left edge onto
  another row of its list, or press Alt+Up or Alt+Down on the focused row. No confirmation;
  the row moves at once and is locked where it lands. Dropped on a group's head, the row joins
  that group unlocked; dropped between the rows of a group, it joins and is locked there. A
  grouped row dropped on its own window section leaves its group (a window whose sessions are
  all in groups shows a place for it while you drag). Another window's section refuses it.
- **End session** ends the session and everything it started (its subagents and tool
  processes). `End?` then takes the place of the id and the time: press Enter or click it to
  end, Escape, Tab or a click elsewhere to keep the session. It waits while it has the focus,
  else for 3 s. Busy or waiting sessions ask once more; in-flight work is lost. The transcript
  stays and Claude Code's picker still offers "Resume session".
- **Archive** ends the session exactly like End session (same confirmations) and keeps it
  off the board afterwards. It shows on the row when you point at it, beside the id, and in
  the menu. It closes the session's Claude Code tab: at once in this window, and in another
  window running this board within a few seconds. The tab is the Claude Code tab with the
  session's title (Claude Code has no command to close one by id), so when two tabs carry the
  same title both stay open. It also moves the transcript from `~/.claude/projects` to
  `%LOCALAPPDATA%\SessionBoard\transcripts`, so Claude Code's session list drops it at its
  next refresh. **Every session archived on the board, running or ended, waits in the Archived
  list at the bottom** ("Show N archived"), newest first, the way Claude Code keeps its archived
  sessions; with "all" they sit in their window section instead. Pointing at one there shows
  Unarchive (it is in the menu too): the transcript comes back, Claude Code lists the session
  again, and the row returns to its window or group. A click on the row brings it back the same
  way and opens it. If an archived session runs again (a resume), it comes back on its own only
  when it is waiting for you. The board cannot put a session into Claude Code's own archived
  list: Claude Code keeps that list in its own storage and offers no command for it. While a transcript is stowed, `claude --resume <id>` and
  Claude Code's own picker do not find the session. A session archived in Claude Code's
  sidebar is put away here too, its status saying "archived in Claude Code"; unarchive it there.
  That flag is read from VS Code's default profile; other profiles, portable installs and
  custom user-data folders are not seen.
- **Search**: typing narrows the sections (running and ended rows) and, after a short pause,
  searches every session on disk by title, folder and id; the results list what the sections
  do not already show. Enter searches by title too. With the **content** switch beside the box
  on (Alt+C in the box switches it), Enter also searches the transcript text (literal,
  case-insensitive, raw transcript text including tool output); turning the switch with a query
  in the box searches it again. The switch is off whenever the board loads. Esc or an emptied
  box clears. The results heading says what was read, "in titles" or "in titles and text". A
  result is a row like the others, with up to two snippets under it; its folder is in the row's
  tooltip and its transcript path in Details. A line above the results says when the pass was
  partial. Click a past session to resume it in the
  window that has its folder open, this one or another, also when the folder was moved since the
  session started (its transcript has to be in the project folder of the new place). With no
  such window the resume command is copied and you can open the folder in a new window as the
  first step. An archived session's status says
  "archived here" or "archived in Claude Code"; a click on a board-archived row brings the
  transcript back before it resumes.
- Command palette: **Session Board: Open Session…**, **Session Board: Search Sessions…**,
  **Session Board: Refresh Usage Limits**, **Session Board: Refresh**. Output panel channel
  **Session Board** logs each decision.

## Steps

The chat shows a session's latest text and replaces the lines it printed between tool calls.
Steps in a row's menu opens that session's story in an editor tab of its own, read from the session's
transcript on disk. The tab opens in the editor group you are in; drag it to the side to read
it next to the chat. A running session is followed live; untick **Follow** to stay where you
are while it grows.

![The Steps tab of a session, with an example story](https://github.com/nghorbani/session-board/raw/HEAD/extension/media/steps.png)

- **Sections in your words**: the story is cut where you said something (a message, an answer
  to a question, a plan approval), and each section is headed by what you said. Under it come
  Claude's texts, the short updates it showed between tool calls, questions, plans, and one
  **Work** line per run of tool calls that says what was done ("Edited core.cjs, ran 2
  commands"). **Details** opens the calls with their commands and results; the **Tool calls**
  switch opens all of them. A section that did work ends in a line such as
  `4m · 16 tool calls · 2 files changed`. The outline on the left lists the sections and
  follows the scroll; in a narrow tab it folds into a drawer.
- **A question shows as it was asked**: header, full text, every option with its description,
  your choice marked, and your own words when you typed the answer.
- **Formatted text, working links**: texts, updates, plans and subagent reports are rendered
  as Markdown. A web link opens in the browser, a folder in Explorer, a file in the editor, a
  Markdown file in the preview. Network and device paths are not opened (the path goes onto
  the clipboard instead), and a path outside the session's folder, the workspace folders and
  your home folder asks first. Nothing is ever run.
- **The strip** on top: active time (the pauses between steps, each counted up to 10 minutes,
  so a session left open overnight does not read as hours of work), sections, decisions, files
  changed and notes. Three tiles are switches: **Decisions** reduces the story to what you
  said and decided (your messages, the questions with your answers, the plans) and leaves out
  the texts and Work lines between, **Files changed** lists the edited and created files per
  section with clickable names, **Notes** keeps the sections that carry a note.
- **Search** takes words (literal, case-insensitive) and looks in everything the story can
  show: texts, commands and their results, questions with their options, subagent reports and
  your notes. ↑ and ↓ move between the hits and open a folded Work line when the hit is
  inside. Beyond 500 hits the count ends in a plus sign (`1 of 500+`).
- **New since you last looked**: the board remembers, per session, the last step you had in
  view and draws a line there the next time you open the tab.
- **Notes**: **+ Note** on any step opens a box, with three quick starts ("Why this?", "This
  is wrong:", "Go back to this"). **Keep note** stores the note on the step; it survives
  restarts and is found by the search. **Send to session** keeps it and puts it into that
  session's chat box, worded as `About your step at 14:02 ("<its first words>"): <your note>`,
  for you to send with Enter; the text is on the clipboard too. **Send all notes** hands over
  every kept note as one message, in the order of their steps. Notes live in
  `%LOCALAPPDATA%\SessionBoard\notes`, one file per note, and go when the session's transcript
  is gone.
- **Subagents** show the task they were given and the report they sent back, as formatted
  text. Their inner steps are not shown.
- **Export** saves the story of the view you are in as **Markdown** or as a **PDF**: the
  whole story, or what Decisions or Notes show of it, with the tool calls listed when **Tool
  calls** is on. Every text is written whole; tool results are left out, and so is the report
  of a subagent unless **Tool calls** is on or you opened that report or its Work line.
  Your own messages are shown without the tags Claude Code puts around a paste. The Markdown keeps
  the texts as they were written, with your messages and notes quoted. The PDF is the story
  as the tab draws it, on a white page with a colour for each part (your messages, Claude's
  texts, the work, questions and plans, notes, errors), printed by Chrome, Edge or Chromium
  on your machine (set the
  environment variable `SESSION_BOARD_BROWSER` to name another Chromium-based browser).
  Without one, the story is saved as an `.html` page and opened in your browser, to be
  printed to PDF from there.

What the story cannot show: Claude Code stores most reasoning as an empty block, so the Work
line says "Thought for 18 s" and no more. The short updates between tool calls are stored in
a reworded form, not word for word as the chat showed them. Slash commands and the output
of local commands are left out; a message of yours that starts with markup or a paste is
shown as you wrote it.

## Context marks

The number on a row you point at is the share of the auto-compact window that the session's last
answer filled; its tooltip and Details have the token counts. The window comes from
`~/.claude/settings.json`: `autoCompactWindow` of the session's model in `modelSettings`, where
`/autocompact` saves it, else the one at the top level. A model whose own context window is
smaller than that compacts earlier; the board does not know its size. From the save mark on
(`CONTEXT_GUARD_THRESHOLD_TOKENS`, default 92 % of the window) the number stays on the row in
amber, and at the window in red. Without a number in the settings (or with `auto`) it is the
token count, and only on a row you point at.

## Recycle context

For a session in a VS Code window with 120k tokens of context or more, busy or idle, that is
not waiting for an answer. Windows only; it needs Node.js on the PATH and Claude Code 2.1.322
or newer.

**Turning it on.** The first click asks, or run "Session Board: Turn On Recycle Context" from
the command palette. It adds one hook to six events in
`~/.claude/settings.json` (SessionStart, CwdChanged, FileChanged, Stop, ConfigChange, PreCompact) and
leaves the rest of the file as it is, with a copy beside it (`settings.json.bak-session-board`).
"Session Board: Turn Off Recycle Context" takes the entries out again; while a session is being
recycled it says so and leaves them, so try again a minute later. Turn it off before you
uninstall the board. Sessions that were open before can use it while they work, or from
their next start, resume, compact or folder change on.

**What happens.** Nothing outside Claude Code can send `/compact` to a running session, so the
hook lowers the session's own compact limit for about two seconds: it writes
`CLAUDE_CODE_AUTO_COMPACT_WINDOW` into `.claude/settings.local.json` of the project, Claude
Code compacts on its next request, and the hook puts everything back. Other sessions in the
folder do not take the limit over. Two sessions of one folder are recycled one after the other.

**The checkpoint** is the session's last message before the compact, with the branch and the
changed files added. The last five of each session are kept in
`%LOCALAPPDATA%\SessionBoard\recycle\checkpoints`, and they go a month after the session's last
one.

**When it does not work**, the row says "not recycled" and why. If the checkpoint was saved but
the session did not compact, the board puts `/compact` into its chat box, in the same process
only (where it cannot, the warning asks you to type it): press Enter within ten minutes, then
tell the session to go on, and the checkpoint comes back after that compact too. Once the session
works on in between, the checkpoint is out of date and is not brought back. The row says so in
every window for as long as it works.

**What it sends.** Nothing leaves the session: the session writes its checkpoint in its own
conversation, and the hook gives that text back to the same session after the compact. That
checkpoint turn is one more answer of the session, on your usage like any other.

A session that runs with all hooks disabled is not protected from the lower limit in those two
seconds. Commands a session has already sent in one go all finish before it can pause.

## Usage limits

The strip at the top shows how much of your 5-hour and 7-day usage windows is used and when
each resets, plus per-model weekly windows and extra usage when your plan has them. Session
Board asks Claude Code's command line for these numbers the same way Claude Code's own usage
screen does: a short, hook-free run that makes no model call, starts no MCP server, leaves
no transcript, and uses the CLI's own login. The board reads no credentials and, apart from
Rename…, sends nothing anywhere. Refreshed every 5 minutes while the view is visible (15 when hidden) and on ↻;
when a refresh fails the last numbers stay, with the failure noted underneath. Subscription
plans only: with API-key billing Claude Code reports no limits.

The strip head also names the account Claude Code's command line is signed in with: the email, with
organisation and plan on hover, read from `claude auth status --json` next to the usage probe.
It is the CLI's login, one per machine, not a per-session account. A logged-out CLI shows "not
logged in", and a Claude Code release without that command shows no account.

## Limits

- Sessions started outside the VS Code extension (a terminal, a background agent) have no
  window and sit under Elsewhere; click copies the resume command.
- A window still running an older Session Board names its section after the most common
  folder of its sessions until that window reloads; a 0.9.x board keeps the old Blinded
  section at the bottom and the activity order until then, and a 0.10.x board shows sessions
  that were blinded there unfolded and unmuted until it reloads (0.11.0 turns them into muted
  sessions).
- The window mapping reads the newest VS Code log run, so a second VS Code instance
  (Insiders, portable) is outside it.
- Each window polls independently (5 s while the view is visible, 15 s hidden).
- A cold content search over a multi-GB transcript corpus is disk-bound and can take seconds.
- The usage numbers come from a CLI reply that Claude Code marks as experimental; if a
  release changes its shape, the strip says so instead of showing wrong numbers.
- Steps reads the transcript's current line of history: a branch you abandoned by editing an
  earlier message or retrying is not shown. A transcript line the board cannot read is
  skipped and counted in the tab's header; a block of a kind it does not know is named in
  its Work line.
- **Send to session** fills the chat box from Claude Code 2.1.322 on. With an older Claude
  Code, a session that runs outside VS Code, or a session owned by a window whose board is
  older than 0.12.0, the text is on the clipboard for you to paste into the session. In the browser page
  it is always the clipboard. A note counts as sent only when the text reached a chat box: a
  session in another window confirms that, and when it does not within 8 seconds the tab
  says so and leaves the note unmarked.
- A search in Steps finds words inside one stored piece of text. A phrase the page puts
  together from two pieces (a tool's name and its path) is not found across the join.
