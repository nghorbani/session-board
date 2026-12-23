# Session Board

[![VS Marketplace](https://vsmarketplacebadges.dev/version-short/nima-ghorbani.session-board-vscode.svg)](https://marketplace.visualstudio.com/items?itemName=nima-ghorbani.session-board-vscode)
[![GitHub release](https://img.shields.io/github/v/release/nghorbani/session-board?label=GitHub%20release)](https://github.com/nghorbani/session-board/releases)

**Every Claude Code session you have running, in one VS Code sidebar: who needs you, who is
still working, and how much room each one has left.**

![Session Board in the VS Code sidebar, with example sessions](extension/media/board.png)

## The problem

Claude Code makes it easy to run several sessions at once: one per repository, one per
ticket, one for the long refactor you check on every hour. VS Code puts each of them in its
own window or tab, and you only find out that one has been waiting for your answer when you
happen to switch to it. Which sessions are blocked on a permission prompt right now? Which
are still working? Which one is about to run out of context? Claude Code's own agents list
shows background agents only, not the sessions you talk to.

## What Session Board does

- **One section per window.** Sessions are grouped by the VS Code window they run in, the
  window you are in first, and each heading carries the number of sessions in it that need
  you. A session waiting on a permission prompt, a question or a dialog is highlighted, with
  what it is waiting for. The ended sessions Claude Code still lists for that folder sit in
  the same list until you archive them. A switch narrows the list to the running ones. The
  activity-bar badge counts the waiting ones.
- **One line per session, its actions a click away.** A row is a light for its state, the
  title, the short name or id and the time. Steps, Details, Rename, Move to group, Lock, Mute,
  Recycle context, Archive and End are under ⋯ at the end of the row or a right-click on it.
- **Groups of your own.** + group makes a group, and Move to group in a row's menu or a drag by
  the row's grip puts sessions from any window in it. Groups with a session
  of the window you are in stand above the window sections, the others below them.
- **Told when it matters.** A toast says when a session starts waiting and when one finishes
  its answer. When no VS Code window has focus, one Windows notification says it instead, and
  a click on it opens the session.
- **Unseen answers stand out.** A session whose answer ended while the board was running
  shows as unseen and counts on its heading until you open it or send it a new prompt.
- **Mute what can wait.** Mute shows on a row beside Archive when you point at it, and in its
  menu. A muted session stays where it is, but raises no toast or notification and counts
  nowhere, even while it waits; a struck bell marks it, and Unmute in the same places turns it
  back on.
- **One click to the session.** A row opens its session where you keep Claude Code, sidebar
  or editor tab, and brings the right VS Code window to the front.
- **Context at a glance.** Point at a row to see how much of its context window the session has
  used. Once it nears the limit the number stays on the row, in amber and then red.
- **Compact without losing the thread.** Recycle context on a row makes the session write a
  checkpoint, compacts it in the same process and lets it go on with the next step, with one
  click. It asks before the first use, because it adds a hook to your Claude Code settings.
- **Your usage limits.** The 5-hour and 7-day windows sit at the top of the view with the time
  each one resets, next to the account the CLI is signed in with.
- **A title that follows the work, shared with Claude Code.** Claude Code titles a session
  from its first question; Rename… in a row's menu suggests a new one from the recent prompts
  and the last answer (one short haiku call) and you confirm or edit it. The title is Claude
  Code's own, so its sidebar and `claude --resume` show it too, and a rename in Claude Code
  shows on the board.
- **Ids you can copy.** Each row ends with the short name Claude Code gives the session
  (`cuvis-ai-8f`), or the first 8 characters of its id; a click copies it. Details in the
  row's menu folds out the full id, the start time, process, window and transcript path, each
  copied by a click, and search finds a session by its id.
- **Claude Code's order, and locks.** The rows come in the order of Claude Code's own list:
  working sessions on top, then by the last message. A lock on a row keeps it in place, and
  a row you drag by its grip stays where you drop it.
- **Auto, running or all.** A header switch shows what Claude Code's own list shows (auto, the
  default: running plus ended ones not archived), the running sessions, or the archived ones
  too.
- **Back where you were after a restart.** A session ends with its window, so closing VS Code
  or restarting its extensions ends every session in it. Their rows stay in that window's
  section, marked ended and in their places, also when the switch is on running: a click
  resumes one, Archive puts it away.
- **End a session.** End session in a row's menu ends it and everything it started; a
  running session asks first.
- **Archive a session.** Archive, on the row when you point at it or in its menu, ends it the
  same way, keeps it off the board and closes its Claude Code tab. It also moves the
  transcript out of Claude Code's project folder, so Claude Code's own session list drops it
  too. It comes back on its own only when it needs you; "Show N archived" lists the rest, and
  Unarchive or a click brings one back, transcript first. Sessions you archive in Claude
  Code's sidebar are put away on the board as well (read from VS Code's default profile).
- **Find any session, ever.** Type to narrow the list and search every session on this
  machine by title. With the content switch beside the box on (Alt+C), Enter searches what was
  said too. A past session resumes in place.
- **Read how a session got there.** Steps in a row's menu opens a session's story in a tab of
  its own: your messages, the texts and short updates it printed between tool calls, every
  question as it was asked with your answer, the plans, and what the tool calls did, one
  section per thing you said. Search it, keep a note on any step, send a note back to the session, and export
  the story as Markdown or PDF.

![Searching every session by title and content](extension/media/search.png)

![The Steps tab of a session, with an example story](extension/media/steps.png)

## Install

You need Windows, VS Code 1.100 or newer and an up-to-date Claude Code extension; the board
runs the Claude Code that extension brings along. Recycle context also needs Node.js on the
PATH and Claude Code 2.1.322 or newer.

- **Marketplace**: search for *Session Board* in the Extensions view (once published).
- **From source**: `pwsh -File build.ps1` packages the extension and installs it; see
  [DEVELOPMENT.md](DEVELOPMENT.md).

Session Board appears as a new icon in the activity bar.

## Usage limits

The strip at the top shows your 5-hour and 7-day usage windows with the time each resets,
plus per-model weekly windows and extra usage when your plan has them. Session Board asks
the Claude Code command line for these numbers the same way Claude Code's own usage screen
does: a short, hook-free run that makes no model call and uses the CLI's own login. It
refreshes every 5 minutes while the view is visible, and on ↻. Subscription plans only;
API-key billing has no limits to report.

The strip also names the account Claude Code's command line is signed in with (the email;
organisation and plan on hover), from `claude auth status --json`. That is the CLI's login,
one per machine, not a per-session account.

## Privacy

Everything stays on your machine. Session Board reads the session files and command-line
output that Claude Code keeps in your user profile, and talks to nothing else. It reads no
credentials and sends nothing anywhere, with one exception you trigger yourself: ✎ passes a
few KB of a session's prompts and last answer to the model through your own Claude
Code, the way a prompt in that session would.

The board changes Claude Code's settings only for Recycle context, and only after you turn it
on: one hook in `~/.claude/settings.json`, and for some seconds per use a limit in the
project's `.claude/settings.local.json`. Recycle context sends nothing either: the session writes
its checkpoint in its own conversation, and the hook gives that text back to the same session.

Session Board is an independent project. It is not affiliated with or endorsed by Anthropic.

## Good to know

- Windows first: on macOS and Linux the list, the usage strip and the search work, but the
  window mapping and ending sessions do not yet; a click copies the resume command instead.
- Built against Claude Code 2.1.276 to 2.1.357. The board relies on the local files and
  command output Claude Code produces, which can change with a release; when they do, the
  board says so instead of guessing.
- Developers: [DEVELOPMENT.md](DEVELOPMENT.md) has the layout, the build, how the pieces work
  and the publishing steps. Changes are listed in
  [extension/CHANGELOG.md](extension/CHANGELOG.md).

MIT license.
