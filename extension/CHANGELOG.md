# Changelog

## 0.16.0

- Pointing at a session shows how full its context is, as a number left of the row's buttons, and the tooltip gives the count: "context 310k of 920k (34%)". Before, a number showed only past the save line. An ended session shows it too, and so does its Details; without `autoCompactWindow` in your settings it is the token count alone
- The percentage uses the auto-compact window of the session's model, where Claude Code's `/autocompact` saves it now (`modelSettings` in `settings.json`), and the one at the top level when the model has none. Before, only the top level counted, so with the newer form no row ever showed a percentage or turned amber or red
- Groups with a session of the window you are in stand above the window sections, the others below them. An ended session counts, whatever the switch shows; an archived one does not. An empty group stays on top, so you can drop a session into it. The browser page keeps every group on top. Move up and Move down work among the groups that stand together
- Recycle context works again on an idle session that has changed its folder. Claude Code forgets the files a hook watches when a session runs `cd`, so the click was never seen and the row said "not recycled: the session did not take the request" after a minute. The hook now listens to the folder change (`CwdChanged`) and sets the watch again. If Recycle context is on, the board adds this event to your `settings.json` once, with a copy of the file beside it
- An idle session that started before this update does not show the Recycle button until its next start, resume, compact or folder change, since nobody can tell whether its watch is still there; the menu says so. It can be recycled while it works
- The board runs the Claude Code that the Claude Code extension brings along, so it needs no `claude` command on your PATH. Before, a missing or old one left the board empty with "claude agents --json failed" and "Unsupported control request subtype: get_usage", often right after the first install. When the extension's one is too old, does not start or crashes, a `claude` on your PATH answers instead. When there is no Claude Code, or only one that is too old, the board now says so and what to update, and it asks for the usage numbers again after a reload or as soon as the extension has another Claude Code
- Turning Recycle context off in one window holds, also while another window updates its hook
- A `settings.json` saved with a byte order mark, as some Windows editors do, no longer hides the context percentage or makes Recycle context look turned off
- The tooltip of a session names its title, which the buttons cover in a narrow side bar while you point at the row
- While a session is being recycled, the row you point at says how far it is ("saving…") where the context number stands; before, the buttons covered it
- In a light theme the amber and red numbers for context and usage are dark enough to read
- A Claude Code that does not answer in 20 seconds is ended completely; before, its process stayed behind with every try
- After you sign out, the usage strip says "not logged in"; before, it kept the last account
- Ending or archiving a background job that is already gone works with the current Claude Code, which words that answer differently

## 0.15.0

- Recycle context: one click saves what a running session is doing, compacts its context and lets it go on, in the same process and without a key press. It is in the row's menu and on the row beside Mute when you point at it, for sessions in a VS Code window with 120k tokens of context or more. The row says pausing, saving and compacting on the way, and "not recycled" with the reason when it fails. The first click asks, because it adds a hook to your Claude Code `settings.json`; "Session Board: Turn Off Recycle Context" takes it out again. Windows only, and it needs Node.js on the PATH and Claude Code 2.1.322 or newer. Sessions that were open before you turn it on can use it from their next start, resume or compact on, or while they work

## 0.14.2

- A click on a past session opens it in the window that lists it, also when the folder it started in was moved or renamed; before, the board copied the resume command. A past session of another open window opens there. The command is still copied when no open window lists the session

## 0.14.1

- Mute shows on the row beside Archive when you point at the row or focus it; on a muted row it is Unmute. It does what Mute in the row's menu does, on the rows whose menu offers it
- Search reads titles only unless you ask for more: Enter searches every session on disk by title, and the transcript text only while the new content switch beside the search box is on (Alt+C in the box switches it). Turning the switch with a query in the box searches it again. The switch is off whenever the board loads. The results heading says what was read: "in titles", or "in titles and text"
- Archive closes a running session's tab only when no other session of that window carries the same title; before, archiving a session started in a terminal could close the tab of another session with its title
- The highlighted row follows you into the tab of a session archived in Claude Code, and drops its highlight when that tab closes while the board reloads after a failed group change
- A session whose group file does not parse is in no group for a lock too, as the board shows it; before, a lock in its window section was refused
- After a group change fails, the browser page fetches the board at once, as the side bar asks its window; a retry then sees what was written part way. An answer older than one already shown is dropped, and so is its failure: an old request that fails no longer puts the outage banner over a newer board
- While a session is ending or archiving, Mute in its menu waits too, as Archive and End do
- After Mute or Archive on a row, the window sections keep their order while the pointer stays on that row (3 s at most), so a second press lands on the same row and not on a session of another window that moved up; a section that appears meanwhile comes after them, this window's too
- The tab close on Archive counts every session that could hold the tab: a running one with the same title in this window, an ended or archived one in any window, also the ones archived in Claude Code that the view leaves out (auto, running). When Claude Code's archive cannot be read, the tab stays open
- A new group that was made but could not take its row: Enter in the name field that comes back puts the row in that group instead of failing on a second create; when the new name then fails, the field comes back with it

## 0.14.0

- Every session is one line now. The actions that sat on the card (Steps, Details, Rename, Lock, Mute, Archive, End) are under ⋯ at the end of the row, which shows when you point at the row, and under a right-click on it; Shift+F10 opens the same menu on a focused row
- A light at the start of the row shows the state by colour and by shape: an amber diamond needs you, a green dot in a ring answered and not opened, a blue dot working, a small grey dot idle, a grey ring kept after a restart, no light ended. Pointing at the row or at its light says the state in words and since when. In a light theme the lights take darker shades
- The row shows the short name Claude Code gives a running session, such as cuvis-ai-8f (its folder and two hex characters), and a click copies it; a long name is cut in its folder part. An ended session, or one without a name, shows the first 8 characters of its id, and a click copies the full id. The time sits at the end of the row and gives way to ⋯ when you point at it
- The context bar is gone: a number shows on the row when the context is past the save line or at the compact line, and Details shows the full count. The chips, the agent name and the window name moved into the row's tooltip and Details
- Groups: + group in the header makes one, and Move to group in a row's menu puts a session in it, from any window. Dragging works too: a row dropped on a group's head joins the group, and one dropped between a group's rows joins it and is locked at that place. A grouped row dragged back onto its own window section leaves its group, locked where it lands between rows or unlocked on the section's head; a window whose sessions are all in groups shows a place to drop them while one is dragged. A drop on another window's section is refused. Groups come first, above the window sections, which list the sessions in no group. A group's menu renames it, moves it up or down and deletes it; its sessions then go back to their windows. Groups are shared by every window and survive restarts, and an archived session keeps its group
- A lock counts in the list it was made in: a group or a window section. A lock made by 0.13.0 is a window lock. Run 0.14.0 in every window: a 0.13.0 window shows grouped sessions in their windows and can turn a group lock into a window lock
- The row of the session whose Claude Code tab you are in is highlighted, as in Claude Code's own list; with a file in front, the session you were last in stays highlighted while its tab is open. The tab is matched by its title among the sessions of this window, so two sessions with one title highlight neither
- Archive also shows on the row itself when you point at it or focus it, beside the id. A running session still asks Archive? first; an ended one is archived at once
- Every session archived on the board, running or ended, waits in the Archived list at the bottom ("Show N archived"), newest first; before, an ended one showed again only with the "all" switch or a search. Pointing at one there shows Unarchive, which brings the transcript back, so Claude Code lists the session again, and returns the row to its place. The board cannot write Claude Code's own archived list (it lives in Claude Code's storage, with no command to reach it)
- Archive closes the session's Claude Code tab: at once in this window, and in another window running this board at its next poll. The tab is the Claude Code tab with the session's title; when two tabs carry that title, both stay open
- End and Archive still ask once more: End? takes the place of the id and the time, waits while it has the focus, and Escape, Tab or a click elsewhere keeps the session
- A click is no longer lost when the board redraws between the press and the release
- Browser front end: `POST /api/groups` takes one change as a JSON body, and `POST /api/locks` takes `within`

## 0.13.0

- The rows come in the order of Claude Code's own session list: sessions that are working sit on top, every other session follows by the time of its last message, yours or Claude's. Running and ended sessions are one list per window; the ended ones no longer sit below the running ones
- The time on a row is the time since its last message; for a working session it is the time since it started working
- A rail on the left edge of every card carries a grip and a lock. The lock keeps a card at its place while the others sort around it, also when you write in it. Drag a card by the grip, or press Alt+Up or Alt+Down on it, and it is locked where it lands. Locks are shared by every window and survive restarts; an archived session loses its lock
- The header switch reads auto | running | all. auto is what open was: what Claude Code lists. A window still on 0.11.3 or 0.12.0 keeps reading the switch correctly
- A window's cards survive a restart. A session ends with its window, so closing VS Code or restarting its extensions used to empty the section under running. Now the cards of the sessions that were running there stay in that window's section, marked ended, with their locks, also under running: a click resumes one, ⤓ puts it away. A session you end while its window stays open leaves the board as before
- The "by activity | manual" switch and the manual order are gone. A session that needs you is no longer pulled to the top; its colour, the badge on the window heading and the notification point at it, and a lock keeps it on top if you want it there. The files of the manual order (`order\`, `sort.json`) stay on disk, unread
- Ended sessions are ordered by their last message, not by the file time of their transcript, which a rename or a new title used to move
- Browser front end: `POST /api/locks` takes a JSON body; `/api/order` and `/api/order/mode` are gone
- A note that could not be saved no longer leaves a temporary file behind in the notes folder
- An unseen mark is no longer lost when its file cannot be read for a moment

## 0.12.0

- Steps: a new row button (≡) opens a session's story in an editor tab of its own, in the editor group you are in (drag the tab to the side to read it next to the chat). It reads the session's transcript and shows what the chat scrolls away: your messages, the texts Claude Code printed, the short updates between tool calls, questions with your answers, and plans. A running session is followed live
- The story is cut into sections, one per input of yours, headed in your own words. Tool calls fold into one "Work" line per run that says what was done; "Details" opens the calls with their commands and results. A section that did work ends in a line with its active time, tool calls and files changed
- A question shows as it was asked: header, full text, every option with its description, and your choice marked
- Texts are rendered as Markdown. A link to a web page opens in the browser, a folder in Explorer, a file in the editor, a Markdown file in the preview. Network paths are refused and copied instead; a path outside the session's folder, the workspace and your home folder asks first
- A strip on top shows active time, sections, decisions, files changed and notes. Decisions, files changed and notes are switches: decisions reduces the story to your messages, the questions with your answers and the plans; files changed lists the files per section with clickable names; notes keeps the sections that carry a note
- Search by words inside the session, with a hit count and next and previous. It covers the options of questions and your notes
- "New since you last looked" marks where you stopped reading the last time, per session
- Notes: write a note on any step. "Keep note" stores it; "Send to session" puts it into that session's chat box, with a line saying which step it is about, and onto the clipboard; "Send all notes" hands over every kept note as one message, in the order of their steps. Notes are kept per session under `%LOCALAPPDATA%\SessionBoard\notes` and go when the session's transcript is gone
- "Send to session" needs Claude Code 2.1.322 or newer in the window that owns the session, and a board 0.12.0 or newer there when it is another window; otherwise the text is on the clipboard for you to paste into the session
- Subagent calls show the task and the report the subagent sent back, as formatted text; their inner steps are not shown
- Export: the Steps tab saves the story of the view you are in as Markdown or as a PDF. Every text is written whole and tool results are left out; the report of a subagent is left out too, unless Tool calls is on or you opened that report or its Work line. The PDF is the story as the tab draws it, on a white page with a colour for each part (your messages, Claude's texts, the work, questions and plans, notes, errors), printed by Chrome, Edge or Chromium on your machine; without one, the story is saved as an .html page and opened in your browser to print from there
- Browser page: `/steps?session=<id>`, `POST /api/steps` (JSON body, 64 KB at most) and `GET /api/steps/poll`. Sending to a session copies the text there

## 0.11.3

- Three filters in the header instead of two: running (only the running sessions), open (the default: what Claude Code's own list shows, the running sessions and the ended ones that are not archived) and all (the archived sessions too, each with its chip; ⤒ brings back one the board archived)
- The ended sessions match Claude Code's list: a window lists its own folder only, no longer the folders of the repository's git worktrees, and leaves out sessions run by scripts (`claude -p`, the SDK) unless `claudeCode.claudeProcessWrapper` is set. 0.11.2 listed those too, and since Claude Code never lists them it never archived them either
- A click on an id copies it: the agent name copies the name, "Session f8005c0d" copies the full id, and every value in the details line copies itself. The details line opens with ⓘ
- The ⧉ button that copied `claude --resume <id>` is gone. A click that cannot open a session (no window for it, the browser page) still copies the resume command
- A running session without a title is headed by its last prompt, else "Untitled"; its agent name sits next to the id
- Reload every VS Code window after the update: a window still on 0.11.2 that switches to "all" makes the other windows show "open"

## 0.11.2

- Ended sessions stay on the board until you archive them, like Claude Code's own session list: each window section lists, under its running sessions, the ended ones of its folder and of that repository's worktrees that are not archived (in Claude Code or on the board), newest first, marked "ended". A click resumes one; ⤓ archives it
- A switch "all | running" in the header hides the ended sessions
- Typing in the search box also searches every session on disk by title after a short pause; the results skip what the board already shows. Enter adds the transcript text as before
- A session without a title no longer shows its agent name twice

## 0.11.1

- Every running session that is not archived stays on the board: the "Show N idle over 2h" fold is gone, so sessions idle for hours or days sit in their window section like the rest. Archived sessions (in Claude Code or with ⤓) are still put away
- A typed filter says so: a line above the sections reads `Filter "<text>": n of N running sessions`, with a clear button
- Rows show the agent name other Claude sessions use for a session (`cuvis-ai-6c`) when it differs from the title, and the details line carries it with a copy button

## 0.11.0

- The board tells you when a session finishes its answer: the focused VS Code window shows a toast "<title>: done" with an Open button, next to the existing toast for a session that starts waiting
- When no VS Code window has focus, one window shows a Windows notification instead, for both ("needs you" and "done"); a click on it opens the session in its window and clears its unseen mark. Several windows never show the same one twice, and a burst shows three and says how many more
- Mute replaces Blind: the bell on a row mutes a session in place. A muted session raises no toast or notification and counts nowhere, but keeps its place, its colour and its order in its section, marked "muted". The folded Blinded groups are gone; sessions blinded under 0.10.0 come up muted
- Settings: `sessionBoard.notifyOnDone` turns the done notifications off, `sessionBoard.systemNotifications` the Windows notifications
- Browser page: a browser notification for a finished answer too; `POST /api/mute/<id>` and `POST /api/unmute/<id>` replace the blind routes
- Every row shows its session id ("Session f8005c0d"); a click folds out the full id, start time, process, window and transcript path, with copy buttons for the id and the path. Search takes an id bare or as Claude Code shows it
- Titles are Claude Code's own: the board keeps none of its own any more. ✎ suggests a title (one short haiku call) and you confirm or edit it; for a session that is not running the board writes it where Claude Code keeps titles, so its sidebar and `claude --resume` show it; for a running session the suggestion goes onto the clipboard and Claude Code's own rename box opens on it. ✎ also works on ended sessions in the search results. Titles set with ✎ in 0.10.x are no longer shown
- Browser page: `POST /api/title/suggest/<id>` and `POST /api/title/<id>?title=` replace `/api/retitle/<id>`
- A window still running 0.10.x shows the formerly blinded sessions unfolded until it reloads

## 0.10.0

- Blinded is per window section: ⊘ keeps the session in its own section, under a folded Blinded group at the bottom of that section, where it stays, waiting or not, until ⊙ brings it back. The group carries its own number (amber when one of its sessions waits); the global Blinded section at the bottom of the board is gone
- A switch in the header picks the order inside the sections: by activity (waiting, working, unseen, idle, then age, as before) or manual. In manual mode every live row gets a ⋮⋮ handle: drag it onto another row of the same section, or focus a row and press Alt+Up or Alt+Down. Waiting and unseen rows keep their colour and their count but stay where you put them; a session you have not placed yet sits on top. The order and the switch are shared by every window and the browser page and survive restarts
- Browser page: `POST /api/order?ids=<comma-joined ids>` and `POST /api/order/mode?mode=activity|manual`
- A window still running 0.9.x keeps the old Blinded section and the activity order until it reloads

## 0.9.1

- The board deletes heartbeat records older than a day from `%TEMP%\claude-sessions-board` while it reads them. Before, one record per window start stayed behind for good and every poll in every window parsed all of them (213 files on one machine after five weeks). A record over 45 s old was and is ignored; it now also goes after a day, as does a `.tmp` file a dying writer left behind
- The 0.9.0 entry below names the blind marker path correctly again (a stray control character had eaten a letter)

## 0.9.0

- Live sessions are grouped by VS Code window: one collapsible section per window, named after its workspace (the window's folder, or the name of a multi-root workspace), the window this board runs in first, the rest by activity; sessions started outside VS Code sit under Elsewhere. The Needs you, Working, Unseen and Idle groups are gone; inside a section the rows keep that order, and "Show N idle over 2h" folds per section
- Every section heading carries a number: the sessions in it that wait for you (amber) or are unseen (green)
- ⊘ on a row blinds the session: it moves under the folded Blinded section at the bottom and stays there, waiting or not, until ⊙ brings it back. Blinded sessions count on the Blinded heading only; the counts line, the tab title, the activity-bar badge, the toast and the browser notification leave them out. The flag lives in `%LOCALAPPDATA%\SessionBoard\blinded\<id>.json`, is shared by every window and the browser page, and goes once the session can no longer be resumed
- A typed filter shows blinded and archived matches in their window section, every section unfolded
- A window names its section through the heartbeat its board writes; a window still running an older board keeps the folder name until it reloads
- Browser page: `POST /api/blind/<id>` and `POST /api/unblind/<id>`

## 0.8.0

- Sessions archived in Claude Code's own sidebar are put away on the board too. The board reads Claude Code's archive list from VS Code's state database (read-only, through Node's built-in SQLite) and marks those rows "archived in Claude Code"; they return when Claude Code unarchives them, and ⤒ is not offered for them
- ⤓ now also moves the transcript out of `~/.claude/projects` into `%LOCALAPPDATA%\SessionBoard\transcripts\<folder>\<id>.jsonl` (a hard link, then the old name goes), so Claude Code's session list drops the session at its next refresh. ⤒, a click on the row or ⧉ moves it back before anything resumes it. While it is stowed, `claude --resume <id>` and Claude Code's own picker do not find the session; the board's search still does
- A move or a restore that fails says so on a notice line above the groups, and as a VS Code warning; the session stays archived on the board
- ✕ is unchanged: Claude Code keeps an ended session in its list until its own auto-archive (`claudeCode.archiveInactiveSessions`, 14 days by default; sessions that are open, waiting or unread are never auto-archived)
- The browser page needs Node 22.13 or newer for the state-database read

## 0.7.0

- New group Unseen between Working and Idle: a session whose answer ended while the board was running and that you have not opened since. Its row says "unseen" with a green mark; opening it from the board, or sending it a new prompt, moves it back to Idle. Sessions that were already idle when the board started are not flagged
- ✎ on a row asks for a new title from the session's progress: one short haiku call over the recent prompts and the last answer, hook-free and without tools. The title is the board's own; Claude Code's files are not written, and a later /rename wins again

## 0.6.1

- The Marketplace page shows its screenshot again; the image link pointed one folder too high

## 0.6.0

- The usage strip now names the account the `claude` command is signed in with: the email, with organisation and plan on hover. It comes from `claude auth status --json`, run beside the usage probe. A logged-out CLI shows "not logged in"; a CLI without that command shows no account and the Output channel says why

## 0.5.0

- ⤓ on a row archives the session: it ends like ✕ does and stays off the board afterwards. An archived session comes back on its own only when it needs you; "Show N archived" lists the rest, and ⤒ or a click on the row brings one back. The board's archive is its own and does not touch Claude Code's
- A session whose record cannot be read or whose process cannot be inspected is no longer reported as gone while its process still runs; ✕ and ⤓ refuse instead
- Background sessions (`claude --bg`) are ended through `claude stop`; killing their process only made the CLI's daemon start it again

## 0.4.3

- ↻ in the usage strip now spins and stays disabled until the refresh has finished; a click within 15 s of the last refresh says "refreshed a moment ago" in the strip, and a failed refresh says why there too

## 0.4.2

- The extension id is now `nima-ghorbani.session-board-vscode` and the Marketplace display name "Session Board for VS Code"; the previous listing was removed by mistake and the Marketplace never releases a removed name or display name. The sidebar still says Session Board. If you installed an earlier build from source, uninstall the old Session Board entry in the Extensions view

## 0.4.1

- Per-model weekly windows (for example "7d Fable") now show up; the strip reads the same limits list as Claude Code's own usage screen

## 0.4.0

- Usage limits now come straight from the Claude Code CLI, refreshed every 5 minutes and on ↻; no status line setup any more. If you pasted the `statusLine` entry for 0.3.1, remove it from `~/.claude/settings.json`
- The strip shows per-model weekly windows and extra usage when your plan has them, and keeps the last numbers with a warning when a refresh fails
- Fixed: the strip stayed on "waiting for the first Claude reply" for sessions run inside VS Code

## 0.3.3

- Sessions renamed with `/rename` now show that name as their heading
- Each row shows one name; the internal agent name moved to the hover tooltip
- Search results highlight the match in titles the same soft way as in snippets

## 0.3.2

- The search row is now just the search box: Enter searches titles and transcript text, Esc clears
- Removed the session count and the hint line under the header

## 0.3.1

- Added your usage limits at the top of the view: the 5-hour and 7-day windows with their reset times. Connect walks you through a one-time paste into `~/.claude/settings.json`
- Fixed status labels wrapping or spilling out of the card in a narrow sidebar

## 0.3.0

- Renamed to Session Board
- Added ✕ on each row to end that session, with an extra confirmation when it is busy or waiting for you
- Added search across every session on disk, by title and by transcript content
- Remote workspaces now see the sessions of your local machine
- The context bar now needs `autoCompactWindow` in `~/.claude/settings.json`; without it the row shows the token count

## 0.2.0

- Jumping to a session in another window now opens it where you keep Claude Code, sidebar or editor tab

## 0.1.0

- First version: every live Claude Code session across all VS Code windows, a badge with the number waiting for you, click to jump
