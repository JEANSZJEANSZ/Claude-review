# Claude Review

Cursor-style batch review for changes made by Claude Code in VS Code and Cursor.

Claude Code writes its edits straight to disk. Claude Review lets Claude finish its whole task first, then
shows you every change across every file in one place. You accept or reject each hunk, each file, or
everything at once. Nothing needs git, and the review works in folders that are not repositories.

<!-- screenshot: review tab (the "Claude Review" page with per-change Undo / Keep) -->

<!-- screenshot: hunk view (inline diff with per-hunk Accept / Reject CodeLens) -->

## Features

- **Tracks Claude's file edits.** Changes made with Claude's `Write`, `Edit`, `MultiEdit` and `NotebookEdit`
  tools are recorded before they are applied. Changes made by shell commands (`Bash`, `PowerShell`) and by
  file-writing MCP tools are captured too (see "Shell (Bash / PowerShell) tracking"). Tool calls made by subagents
  count the same way. Like Cursor, the review shows the latest prompt's changes: when you send Claude a new
  prompt, every change still pending from earlier prompts is kept automatically (see "How it works").
- **Review tab.** When Claude finishes a turn with pending changes, a `Claude Review` tab opens showing every
  changed file (added, modified or deleted) as a diff: removed lines in red, added lines in green, line numbers
  and a few lines of context, with long unchanged stretches folded. Code is syntax-colored with your active
  color theme, the same way the editor colors it (files over 150,000 characters and lines over 1,000 characters
  stay plain, and new code is colored once Claude stops). The tab opens
  when all the code is colored: with hundreds of changed files that takes some seconds, and the status bar shows it.
  Keep All in the chat bar and the `Changes` tree already works then. Every change ends with real **Undo** and
  **Keep** buttons; each file has Open in Editor, Undo File and Keep File; a floating bar at the bottom has
  previous / next change, the `i/N` position, Undo All and Keep All. Inside the tab, `Ctrl+Alt+Y` keeps and
  `Ctrl+Alt+N` undoes the highlighted change, and `Alt+F5` / `Shift+Alt+F5` move between changes. After each
  Keep or Undo the next change is highlighted. The page updates in place as you or Claude change files. To edit
  code by hand, use Open in Editor. The tab opens once per completed turn, never while Claude is still working.
  Turn this off with the `claudeReview.openOverviewOnStop` setting. It opens as a tab in the current editor group.
- **History.** Go back to the files as they were before an earlier prompt, also when the changes came from a shell
  command or were already kept. A restore can be undone. See "History".
- **Next to the Claude chat.** While changes are pending, a `Claude Review` view appears in Claude Code's own
  sidebar: `N Files · Undo All · Keep All · Review` and the changed files with `+added −removed` counts. Click a
  file to open it; hover it for Undo File / Keep File. It is a separate section of that sidebar (drag its divider
  to size it once), not part of the chat input. This view needs the Claude Code extension; with the Claude Code
  CLI alone, use the review tab and the `Changes` tree.
- **Sidebar tree.** The `Changes` view in the Claude Review activity bar container lists pending files, with
  Accept File / Reject File on each row and Accept All / Reject All in the title bar. Files also get decorations
  in the Explorer.
- **Inline diff with per-hunk actions.** Open in Editor (or the tree) shows a file in VS Code's inline diff editor,
  where you can also edit. Every change has clickable `Accept` / `Reject` CodeLens links below it (`Ctrl+Alt+Y` /
  `Ctrl+Alt+N` also work), and hovering a change shows the same links. The editor title bar has Previous Change,
  Next Change, Undo All, Keep All, Accept File and Reject File. The status bar shows `Claude i/N`, the change at
  the cursor among all pending changes; click it for the next change.
- **Status bar.** Shows the number of pending files and changes, and `Claude editing...` while Claude runs.
- **Safe while Claude runs.** Accept and Reject are disabled while a Claude turn is in progress, so the review
  never races Claude's writes.

### Inline diff editor settings

While a review diff tab is open, the extension sets `diffEditor.renderSideBySide` to `false` (inline mode) and
`diffEditor.codeLens` to `true` (so the Accept / Reject CodeLens links render). When the last review diff tab closes it
restores your previous values. If you already prefer inline mode, nothing changes. Because these are user
settings, other diff editors (for example git diffs) also render inline while a review tab is open.

## Install

1. Build the package (or use a `claude-review-<version>.vsix` you were given):

   ```sh
   npm install
   npm run package
   ```

   This produces `claude-review-<version>.vsix` in the project folder.

2. Install the `.vsix`:

   - **VS Code:** `code --install-extension claude-review-<version>.vsix`, or open the Extensions view, click
     `...` and choose **Install from VSIX...**.
   - **Cursor:** open the Extensions view, click `...` and choose **Install from VSIX...**.

3. Reload the window if prompted.

Requires `node` on PATH: the hooks run as `node -e "…" -- "…/dist/hook.js" --claude-review <Event>`, where
`…/dist/hook.js` is in the installed extension's folder.

### Updates

The latest release is always at <https://claude-review.pages.dev/claude-review-latest.vsix>.

Once installed, Claude Review checks for a newer version 5 seconds after the window opens, every 30 minutes, and
when you come back to the window after a while. When one is available it shows a notification: **Update Now**
downloads it, checks it against the checksum the release site lists, and installs it; **What's New** shows the
release notes; **Skip This Version** stops offering that version. Run **Claude Review: Check for Updates** to check at
any time.

Settings: `claudeReview.update.mode` (`notify`, the default; `auto` to install without asking; `off` to stop
background checks) and `claudeReview.update.intervalMinutes`. Updates come only over https.

## Enable per workspace

Review is off until you enable it for a workspace:

1. Open the workspace folder (single folder or multi-root workspace).
2. Run **Claude Review: Enable for this Workspace** from the Command Palette.
3. Check the preview. The extension shows a diff of `.claude/settings.local.json` (current vs proposed) and asks
   for confirmation before writing. It adds hook entries for `UserPromptSubmit`, `PreToolUse`, `PostToolUse`,
   `PostToolUseFailure` and `Stop`, and with Claude Code 2.1.335 or later also for `Interrupt`, `StopFailure` and
   `SessionEnd`. It keeps every hook you already have. After you confirm, Enable closes its own preview tabs.

If an open editor blocks the write, Enable says "Close any editor showing .claude/settings.local.json and run Enable
again". Do that and run Enable again.

Use **Claude Review: Disable for this Workspace** to remove the extension's hook entries. If Enable created
the file and nothing else was added to it since, Disable removes the file again. Disable also deletes the folder's
stored Undo data, asking first when changes are pending (see "Storage"). Hooks are written
to `.claude/settings.local.json`, which is normally git-ignored, not to the shared `settings.json`.

### Multiple folders

- Enable lets you pick several folders at once. Folders that are not enabled yet are pre-checked.
- When some folders are enabled and others are not, the extension offers to enable the rest. Choose Don't Ask to stop the offer.
- If a Claude session started in one folder edits files in another open folder, those edits show under the folder that owns the file. That folder also locks while Claude runs.
- Bash changes in other open folders are tracked too, when `claudeReview.trackBash` is on.
- Not covered: a Claude session started in a folder that is not a workspace folder, and is not inside one, gets no hooks.

## Commit messages

Claude Review can write a commit message for your changes and fill the commit box. It never commits: you
review the text and commit it yourself.

- **Source Control:** the ✨ button in the Source Control title bar writes the message for that repository.
- **Command Palette:** `Generate Commit Message with Claude` writes the message for the repository with the most
  pending files. If only one repository is open, that one is used. If the extension cannot tell which one you
  mean, it asks you to pick.

The message comes from your own Claude Code login. The extension runs the `claude` CLI headless with the model
in `claudeReview.commitMessage.model` (Haiku by default). Tools, MCP servers and hooks are turned off for this
run, and the run does not start in your project folder, so your project's CLAUDE.md and hooks are not loaded. Your
personal Claude Code settings and your user-level CLAUDE.md still apply.

The CLI is found in this order:

1. `claudeReview.commitMessage.claudePath`, when it is set.
2. The binary bundled with the Claude Code extension (the newest installed version).
3. `claude` on your `PATH`.

If none is found, the error asks you to install the Claude Code extension or set `claudePath`.

### Settings

| Setting | Default | What it does |
|---|---|---|
| `claudeReview.commitMessage.model` | `haiku` | Model that writes the message: `haiku`, `sonnet` or `opus`. Any other value uses `haiku`. |
| `claudeReview.commitMessage.body` | `true` | Adds a body under the header: a blank line, then bullets on what changed and why, wrapped at 72 characters. Off writes the header only. |
| `claudeReview.commitMessage.claudePath` | empty | Full path to the Claude Code CLI. Machine scope: workspace settings cannot set it. |

### Style

The message follows the repository's own style. If at least 60% of the last 20 commit subjects use Conventional
Commits (`type(scope): subject`), the message does too, with a header of at most 72 characters. Otherwise it is a
plain subject in the same case as the recent subjects. A repository with no commits gets Conventional Commits.

### Writing and replacing

- While it writes, Source Control shows progress and a notification offers **Cancel**. Cancelling stops the
  Claude run and leaves the commit box as it was.
- If the commit box already has text, the extension asks **Replace** or **Keep mine** before it changes anything.
- Each call to Claude has 60 seconds. With the one retry, a run can take up to about 2 minutes before it fails with
  an error. If the subject breaks a rule (past tense, trailing period, too long), Claude gets one retry, then the
  extension fixes the subject itself. If Claude's answer is unusable twice in a row, you get an error and the commit
  box is left as it was.

### Privacy

What is sent to Claude:

- The diff of your staged changes. When nothing is staged, the diff of unstaged changes plus untracked files.
- The output of `git diff --stat`: the names of all changed files and how much changed in each. Very large changes
  list at most 200 files, plus a count of the rest.
- The subjects of the last 20 commits, so the message matches their style.

The diff is trimmed: at most 200 diff lines per file (changed and context lines), 500 characters per line and
60,000 characters in total.
Of untracked files, only the first 50 lines of up to 20 files are sent. Files that do not fit are listed by name only.

Not sent:

- Lock files (`package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`, `Cargo.lock`, `poetry.lock`, `composer.lock`),
  minified files (`*.min.js`, `*.min.css`) and binary files. Only their names appear.
- Secret files: `.env` files (any name starting with `.env`, such as `.env.local`) and key or credential files
  (`*.pem`, `*.key`, `*.p12`, `*.pfx`, `id_rsa*`, `id_dsa*`, `id_ecdsa*`, `id_ed25519*`, `credentials.json`,
  `.npmrc`, `.netrc`). Only the file name is sent, never the content. This includes such a file that git detects
  as renamed or copied, and such a file that is untracked.

Known limit: a copy of one of these files can still reach Claude if it was edited so much that git no longer matches
it to the original, or if it was copied into an untracked file under another name.

## Keybindings

| Command | Keybinding | Context |
|---|---|---|
| `claudeReview.acceptHunk` | `ctrl+alt+y` | `claudeReview.fileHasHunks && !claudeReview.running` |
| `claudeReview.rejectHunk` | `ctrl+alt+n` | `claudeReview.fileHasHunks && !claudeReview.running` |
| `claudeReview.acceptFile` | `ctrl+alt+shift+y` | `claudeReview.fileHasHunks && !claudeReview.running` |
| `claudeReview.rejectFile` | `ctrl+alt+shift+n` | `claudeReview.fileHasHunks && !claudeReview.running` |
| `claudeReview.nextHunk` | `alt+f5` | `claudeReview.fileHasHunks && !claudeReview.running` |
| `claudeReview.prevHunk` | `shift+alt+f5` | `claudeReview.fileHasHunks && !claudeReview.running` |

Other commands (in the Command Palette): Accept All, Reject All, Open Review Tab, Show Changes, Unlock
Stale Review, Clean Up Storage and Remove Hooks From All Folders (see "Storage"). Rebind keys in
**Keyboard Shortcuts** as usual.

## History

Below the files, the Claude Review tab has a **History** section for each folder: every prompt that changed files, with
its time and the number of files. The tree has the same list under **History**. With nothing pending, open the tab with
**Claude Review: Open Review Tab** in the Command Palette. Only prompts sent after the update to 0.7.0 are there.

- **Show changes** shows what a prompt changed, file by file. Files that are not text are named but not shown.
- **Restore** puts the files back as they were before that prompt, so it undoes that prompt and every later one. A
  question first says how many files change, which ones are deleted, and which ones may have other edits. You can leave
  those out with **Restore, skip edited files**.
- **Undo restore** reverses a restore. Your current files are saved before each restore. The restore is an entry in the
  History too, and like every entry it is deleted in the end (see the limits below).

What Restore leaves alone, and names:

- a file with unsaved changes in the editor. Save or revert it, then restore again;
- a file that another Claude chat was also changing at that moment;
- a file whose saved copy is damaged, or that cannot be read right now.

Good to know:

- Restore does not run while Claude is working, and never writes outside the project folder.
- It covers the folders that are open in this window. If the prompt also changed a folder that is not open, that folder
  stays as it is.
- An edit that you make with another program while Claude is still working on the same prompt counts as part of that
  prompt, so the question does not name the file as edited. Files you save in VS Code are named. **Undo restore** brings
  your edit back in both cases.
- Some changes can be missing: when shell tracking is off or could not finish, and symbolic links. The entry then says
  so.
- Empty folders are not saved.

| Setting | Default | |
|---|---|---|
| `claudeReview.history.maxTurns` | `20` | How many prompts are kept per folder (at most 200). The oldest are deleted when you send a new prompt. `0` turns History off, and the next prompt deletes what is stored. |
| `claudeReview.history.maxMB` | `200` | Largest size per folder, in MB (10 to 5000). |
| `claudeReview.history.aiSummary` | `false` | One sentence from Claude Haiku about what each prompt changed. |

**Summaries are off by default.** They send the diff of each prompt to Claude with your Claude Code login and use your
limits. Binary files, and files that look like secrets by their name (`.env`, key files), are left out. Secrets inside
other files are not detected.

## How it works

- Claude Code calls `hook.js` (shipped in the extension) on `UserPromptSubmit`, `PreToolUse`, `PostToolUse`,
  `PostToolUseFailure` and `Stop`, and from 2.1.335 on also on `Interrupt`, `StopFailure` and `SessionEnd`.
- Before the first edit to a file in a review cycle, the hook saves that file's original content as a
  **baseline**. Later edits never overwrite the baseline, so each review compares against the state before
  Claude first touched the file.
- The extension diffs each baseline against the file on disk. Accepting a hunk moves the baseline toward the
  current file. Rejecting a hunk moves the file back toward the baseline, through the editor where possible so
  Ctrl+Z undoes the reject.
- A file is pending while its baseline and current content differ. When everything is resolved, the baseline is
  deleted.
- **Pending changes are kept automatically when you send the next prompt**, like Cursor's review. On
  `UserPromptSubmit` the hook keeps the changes this session made in the session's folder, and older changes that
  carry no session id (it deletes their baselines exactly as Keep does; your files on disk are not touched), so the
  Review tab normally shows only the latest prompt's changes. Another Claude session's pending changes in the same
  folder stay until that session's own next prompt, or until you review them if that session has ended.
  A file that both sessions changed is one entry in the review. It is kept at the next prompt of the session that
  changed it first, but not while the other session is still working or was interrupted.
  A new chat and `/clear` each start a new session, so an older chat's changes wait for your Keep or Undo.
  Changes the previous turn made in other open folders (routed edits, shell changes in sibling folders) are kept
  too; other pending changes in those folders, and folders another Claude session is using right now, are left
  alone. This always happens; there is no setting to turn it off. Review (or Undo) what you want before sending the
  next prompt. `hook.log` records `auto-kept N pending file(s) from the previous prompt`.
- **After Esc or an API error.** With Claude Code 2.1.335 or later the review unlocks right away, so you can Keep or
  Undo at once. Older versions do not report an interrupted turn: the review stays locked until the next turn in this
  folder ends normally, or until you unlock it (see "Stale review and Unlock"). The version of the Claude Code extension
  in this editor counts; with only the Claude Code CLI, the rules for older versions apply.
  With every version, the interrupted turn's changes are not auto-kept by the next prompt: they stay pending and show
  together with that prompt's changes, until the first prompt after a turn that ends normally. This also holds after
  several interruptions in a row, and in other open folders that turn changed.
  Each Claude session is tracked on its own: a normal end in one session does not free another session's interrupted
  changes, also not in a file that both changed. With Claude Code 2.1.335 or later, a folder also stays locked while another session is still working in it;
  a session without any sign of life for 30 minutes no longer counts. With older versions, a normal end in one session
  unlocks the folder for all, and shell changes the other session makes after that are not recorded until its next
  prompt. A prompt or the end of a turn in one session does not touch the other session's running
  shell calls, and another open folder that both changed stays locked until both are done.
  Changes are also left pending when a folder's lock stays busy or the hook runs out of time (both logged).

### Shell (Bash / PowerShell) tracking

Edit, Write, MultiEdit and NotebookEdit are captured exactly, just before they run. Changes made through the
`Bash` tool, or the `PowerShell` tool Claude Code uses on Windows (`sed`, `rm`, `Remove-Item`, `mv`, code
generators), cannot be seen in advance. So just before each shell call the hook takes a snapshot of your project
in a private git repository at `~/.claude-review/<project-hash>/shadow.git` (your own `.git` is never touched, and
`.gitignore` is honored; `.git/info/exclude` is not). When the call ends, every file that differs from the
snapshot and has no baseline yet gets one, so it shows up in the review. A deleted file shows up as deleted, so
Undo restores it. Turns that never run a shell pay nothing.

- Only changes made while a shell call runs are counted. Files you save yourself in the editor during that time are
  skipped. A file that you or another program write while the snapshot before the call is still being taken is left out
  too. If you save a file in that moment and the call then changes it, Undo cannot tell your text from Claude's: the
  change is not shown, and a warning says so. If the call deletes it, Undo may bring back the text from before that save.
  A call ends at `PostToolUse`, or at `PostToolUseFailure` when the command fails. A background call
  (`run_in_background`), and a call Claude Code reports no end for (for example one you cancel), stays open until
  the turn ends; while it is open, every change since it started is counted (see Known limits).
- MCP tools whose name contains `write`, `edit`, `create`, `move`, `rename`, `delete`, `file` or `patch` are
  handled like shell calls. Other MCP tools are not snapshotted.
- Git repositories inside the folder are snapshotted on their own, with their own `.gitignore`. This includes
  repos inside repos and repos created during the turn. When Claude runs `git init` in a folder that already had
  files, those files are never shown as added, so Undo never deletes them. A file that was in the folder's snapshot
  keeps its "before" content; a file the snapshot did not hold (for example one the outer `.gitignore` ignores) is
  not tracked.
- A file a shell call adds shows as added only when it was created during that call, judged by the file's creation
  (birth) time. Undo deletes an added file, so a file that is older than the call, or whose age is unknown, is never
  shown as added: for example files a `.gitignore` edit stops ignoring, or a file moved in from outside the folder.
  A file renamed or moved inside the folder (`mv a b`) keeps its creation time, so it shows only as a deletion of
  the old path: Undo restores `a` and leaves `b` in place.
- A file that was there before the call but could not be saved is never shown as added, and Undo never touches it: for
  example an ignored file over 1 MB, a file in an ignored folder, or a file another program had locked. This also holds
  when the command replaces the file or changes `.gitignore`.
- Copies hold the exact bytes of the file. Git attributes (line endings, Git LFS) do not change them, neither the
  project's nor your global ones.
- Small gitignored files (1 MB or less, for example `.env`) are captured too, at most 2,000 per snapshot (and at
  most 10,000 ignored files are checked). Their "before" copy is stored as a baseline under `~/.claude-review/`,
  like any other baseline. Ignored folders (`node_modules`, `dist`, ...) are not entered. An ignored file that
  grows past 1 MB is dropped from the snapshot.
- Projects with more than 20,000 non-ignored files are skipped, as is a machine without `git`.
- A snapshot may take at most `claudeReview.snapshotBudgetSeconds` seconds (default 20, 5 to 50). Claude waits
  for the hook on every shell call, so the whole hook run is held to about 45 seconds to keep each call
  responsive (well inside Claude Code's own command-hook timeout). When a snapshot runs out of time, git keeps
  indexing in the background, so the next turn is faster.
- When shell changes may have been missed (a snapshot timed out, too many files, still indexing), a warning
  appears once per folder per turn. **Show Log** opens the details; **Don't Show Again** turns the warning off for
  that folder; **Dismiss** closes it. The status bar tooltip lists this turn's warnings.
- Turn shell tracking off with the `claudeReview.trackBash` setting. The extension mirrors it to `config.json` in
  the storage folder, which the hook reads.
- Upgrading: the hook now also listens to `PostToolUse`, `PostToolUseFailure` and MCP tools. Enabled workspaces are refreshed on
  extension activation; if a workspace still shows no shell changes, run **Claude Review: Enable** again.

### Known limits

- A file watcher or dev server that writes while a shell call runs is still counted as Claude's change.
- While a background shell call (or a call with no reported end, such as a cancelled one) is open, it stays open
  until the turn ends, and every non-editor change made since it started is counted as Claude's, including your
  own terminal commands.
- A Claude session started in a folder that is not a workspace folder, and is not inside one, gets no hooks.
- Two Claude sessions that change the same file share one entry in the review. Once the other session's turn has ended
  normally, the next prompt of the session that changed the file first keeps the changes of both. When shell calls
  overlap, the session whose call started first counts as the first.
- A file that one session changes while the other session's shell call runs counts for both, so it can stay pending until
  both turns have ended.
- When an edit waits for your permission for more than 30 minutes and another session ends its turn meanwhile, the review
  unlocks but the edit is still recorded. Until that session's next prompt or end (at most one day), your own changes to
  that file can show up as Claude's.
- While one session's shell call runs, another session's prompt does not auto-keep what changed since that call started.
  It stays pending until a later prompt.
- When one session edits a file that the other session's running shell call has already changed, the saved copy holds the
  file with that change. Undo goes back to that state, not to the one before the shell call.
- A shell call of a session that shows no sign of life for 30 minutes (for example because it waits for your permission)
  may not be recorded when another session works in the same folder in the meantime.
- **After an extension update**, the hook entries of projects that are not open in the editor still point into the
  old extension folder until the editor starts again and refreshes them (a few seconds after start; a project that is
  too slow to read is tried once more about a minute later, and opening it in the editor repairs it). Until then,
  Claude sessions in those projects are not recorded. The hook does nothing and shows no error.
- Compact Storage stops when Claude needs the folder. Run Compact again later for the rest. In rare cases a shell call
  made at that moment is still not recorded, and a notice says so.
- A subagent in the background can go on after you press Esc or after the turn ends. Until your next prompt, changes it
  makes with shell commands are not recorded. Its file edits are recorded, but an edit that waits more than 10 minutes
  for your permission may not be.
- If you go back to version 0.6.0, or another editor on this PC still uses it for the same project, the next prompt
  keeps the changes of an interrupted turn. Keep or Undo them first.
- Ignored directories (`node_modules`, `dist`, ...) and ignored files over 1 MB are not captured. Beyond 2,000
  small ignored files per snapshot, the rest are not captured until a later snapshot picks them up.
- Symbolic links that a shell call makes or changes are not shown.
- New files that a shell call makes in a folder that was ignored before the call are not shown, even if the call also
  changes `.gitignore`.
- With `claudeReview.trackBash` off, only Write, Edit, MultiEdit and NotebookEdit are captured.
- Added files from shell calls are found by file creation (birth) time. Where the file system does not report it
  (some Linux file systems, network drives and containers), new files made by shell commands may not show as
  added, and a warning says: "New files created by shell commands can't be shown as added on this filesystem."
  Changes to existing files still show. Files Write and Edit create are not affected.
- On a network share whose clock is ahead of your PC's, new files made by shell commands do not show as added, and the
  same warning appears. The clock is only checked when the disk is tested. If it runs ahead later, a file made shortly
  before a shell command can show as added, and Undo deletes it.
- A snapshot does not know the files in a folder you cannot open (for example one owned by root). If one shell call makes
  the folder readable and also replaces a file in it, that file can show as added, and Undo deletes it.
- Tools that give new files old timestamps also make them not show as added: on macOS, `tar x`, `unzip`, `cp -p`,
  `rsync -a` and npm's package extraction (setting an old modified time pulls the creation time back); on Windows,
  `robocopy /COPY:T`.

### Stale review and Unlock

The hook marks `running` while Claude works and clears it when the turn ends. With Claude Code 2.1.335 or later that
includes Esc, an API error and the end of the session. If Claude crashes or is killed, or an older version is
interrupted, the flag can stay set and block Accept and Reject. After 30 minutes without activity, the status bar shows
`Claude Review: locked (stale)`; clicking it asks to confirm and then unlocks. You can also run
**Claude Review: Unlock Stale Review** from the Command Palette (it is only offered while the review is stale).
Unlock does not change any file, and the crashed turn's changes stay pending at the next prompt. If Claude is active
again in the meantime, the review stays locked and a message says so. If Claude was still working after all, the review
locks again at its next edit or shell call.

## Storage

Claude Review keeps its data outside your project, under `~/.claude-review/` (on Windows, `%USERPROFILE%\.claude-review\`),
or under the folder named in `CLAUDE_REVIEW_HOME` if that is set. Nothing is written into your repository, and no git
commits or `.gitignore` changes are made.

What is there:

```
~/.claude-review/
  enabled-projects.json        the folders Enable has turned on
  created-settings.json        the settings files Enable created (so Disable and uninstall know which to delete)
  fs-probe.json                per device: whether file creation times are reliable; and folders where the test was
                               refused or could not tell, with the time (see Limitations)
  <project-hash>/              one per workspace folder: a 16-character hash of its path
    baselines/<file-hash>.json one per pending file: original content and encoding
    changed-by/<file-hash>.jsonl other sessions that changed the file too (session ids and times, no content)
    state.json                 { running, updatedAt, turns, turnStartedAt, unfinishedSince, ... }; turns: each
                               session's latest turn, and since when its changes stay pending; prevTurn: the other
                               folders the last turn changed, and when; carry: the same for a turn interrupted with Esc;
                               unfinishedSince: start of the oldest turn since the last normal Stop (auto-keep keeps
                               nothing captured after it)
    history/<prompt-id>/       one per prompt that changed files, and per restore: turn.json (the prompt, cut to 500
                               characters, and file fingerprints) and files/ (each file as it was before)
    config.json                { trackBash, snapshotBudgetSeconds, historyMaxTurns, historyMaxMB }, written by the
                               extension
    project.json               the workspace folder's path
    root.json                  the windows that have this folder open (edits made from other folders are routed here)
    last-used.json             time of the last prompt or tool call (written at most once an hour), used by auto-prune
    shadow.git/                private snapshot repo for shell tracking
    shadow-nested/             one snapshot repo per git repo inside the folder
    shadow-gaps.json           files the shell snapshots left out, so Undo never deletes them
    notices.json               warnings about shell changes that may have been missed
    user-saves.json            files you saved in the editor during a shell call
    hook.log                   hook errors, if any
```

Baselines hold the "before" content of every pending file. This includes small gitignored files changed by a shell
command, such as `.env` (see Shell tracking). They stay on your machine and are deleted when the file is resolved. The
snapshot repos (`shadow.git/`, `shadow-nested/`) also keep copies of those small gitignored files, including the current
`.env`, after the review is resolved.

The History keeps such copies too, after you keep or undo a change, until its limits delete them. It also keeps the first
500 characters of each prompt. Nothing here is sent over the network, unless you turn on `claudeReview.history.aiSummary`.

### Deleting it

Three things delete a folder's stored data:

- **Disable for this Workspace** deletes the data of each folder it disables. If changes are pending or the folder has a
  History, it asks first: **Delete** removes the hooks and the data, **Keep data** removes only the hooks, and **Cancel**
  changes nothing. If there is neither, it deletes the data without asking. Disable does not check whether another VS Code window has
  the folder open.
- **Claude Review: Clean Up Storage** lists every stored folder with its size, when it was last used, its pending
  count, the size of its History, and `missing` when its workspace folder no longer exists. Pick folders, then **Delete**, or **Compact**.
  Compact runs `git gc` on the snapshot repos to make them smaller and deletes nothing. A folder with pending changes
  or a History, or open in a window, asks once more before it is deleted.
- **Auto-prune** deletes folders, with their History, that have not been used for `claudeReview.storage.pruneDays` days. It runs when the
  extension starts, at most once a day, and skips folders with pending changes, a running turn or an open window. A
  turn that crashed no longer counts as running once the folder has not been used for that many days.

You can also delete a folder under `~/.claude-review/` by hand. Nothing checks anything in that case.

Setting: **`claudeReview.storage.pruneDays`** (a number, default `30`, minimum `0`). `0` turns auto-prune off, including
the cleanup of leftover `.deleting-*` and `.deleted-*` folders from earlier deletes. A leftover that still holds pending
changes you did not agree to delete is put back instead of deleted. Clean Up Storage and Disable are not affected.

### What protects your data

- **While Claude runs in the folder.** Disable refuses the whole folder ("Claude is running in this folder; try again
  when it stops."), Clean Up Storage skips it, and auto-prune skips it. With several folders picked, the message names
  the ones that were refused, and the others are still disabled. Each delete checks again under the folder's
  lock, just before it removes anything. If Claude starts in a folder while Disable's question is open, Disable
  leaves that folder alone (its hooks and its data stay, and a message says Claude is running); other folders in the
  same run are still disabled. A turn that crashed leaves the folder marked as running until you run
  **Unlock Stale Review**, and until then Disable and Clean Up Storage do not delete it. Auto-prune deletes it after
  `pruneDays` days without use, if nothing is pending.
- **Pending changes.** Auto-prune never deletes them, also when one is saved while the folder is being deleted: the
  delete is then cancelled. Clean Up Storage and Disable can delete them, but only after you confirm the prompt that
  gives the count. If a change is saved after Disable has checked the folder, or the saved changes cannot be read, the
  data is kept and a message says so.
- **Remove Hooks From All Folders and uninstalling** never delete stored data. Remove Hooks From All Folders
  skips folders where Claude is running (it checks again after you confirm), and names them in its summary.

## Limitations

- **JSONC settings files are refused.** If `.claude/settings.local.json` contains comments or trailing commas,
  Enable stops with an error and does not modify the file. Fix the file to plain JSON, then run Enable again.
- **Requires `node` on `PATH`.** The hooks run as `node -e "…" -- "…/dist/hook.js" --claude-review <Event>`. If the
  extension folder is gone (for example, the extension was deleted by hand), the hook does nothing and shows no error.
- **Creation-time probe file.** The first time a folder needs it on a device, shell tracking creates and deletes a
  short file named `.claude-review-probe-<pid>-<random>` in the workspace folder, to test whether file creation times
  are reliable. The result is kept in `fs-probe.json` under the storage root, so this happens once per device (some
  network shares are probed each time). It takes a moment, or about 2 seconds on a disk that stores times in steps of a
  second or more (for example some USB disks). Where the test is refused, or the drive's clock is ahead of your PC's, it
  runs again after an hour. If the hook is killed at that moment, the file can stay behind; a shell command more than a
  minute later usually removes it. It is never tracked or shown as a change. The notice about new files is under
  "Known limits" above. In rare cases a shell call makes such a file for a moment next to a changed file, to compare the
  clock of the disk with that of your PC.
- **Extension folder path with `$` or a backtick.** Not supported in Git Bash or PowerShell: an extension folder whose
  path contains `$` or a backtick (`` ` ``) does not work there.
- **Binary and non-UTF-8 files** get file-level Accept / Reject only, with no hunks. Binary files (images,
  databases, archives) are still tracked and can be undone. They are listed in a collapsed "Binary files (N)"
  section at the bottom of each folder, in the Review tab and the `Changes` tree, with Keep All Binaries and Undo
  All Binaries. Set `claudeReview.showBinaryFiles` to `false` to hide them. Hidden binary files are still
  captured, Keep All / Undo All still act on them, and the Review tab says how many are pending.
- **Conflict rule: Claude wins.** There is no merge. If you edit a pending file, your edits appear as part of
  the pending diff.
- **Inline diff settings are global.** See "Inline diff editor settings" above. Windows coordinate: the settings
  are restored when the last window with a review tab closes it (or is closed). If VS Code crashes, or the
  extension is disabled or uninstalled while a review tab is open, `diffEditor.renderSideBySide` and
  `diffEditor.codeLens` may stay changed. To reset them, delete both keys from your user settings. To avoid this,
  close review tabs before disabling or uninstalling. A change you make to either setting during a review is kept.

## Uninstall

1. Close any open review tabs, so the two `diffEditor` settings are restored (see Limitations).
2. Optional: run **Claude Review: Disable for this Workspace** in each workspace where you enabled it. This removes
   the hook entries from `.claude/settings.local.json` and asks what to do with the Undo data (see "Storage"). Do this
   while the extension is still installed.
3. Uninstall the extension from the Extensions view (or `code --uninstall-extension MarqoChocolate.claude-review`).
   Uninstalling also removes this editor's hook entries from the folders you enabled. This also works when the editor's
   extensions folder is reached through a link (a junction or symlink). It deletes
   `.claude/settings.local.json` only when Enable created it and nothing else is left in it, and the `.claude` folder
   too if Enable created that and it is then empty. It does not delete stored Undo data. In Cursor, this removal has
   not been confirmed yet: if hook entries stay there, run **Claude Review: Remove Hooks From All Folders** before
   uninstalling. That command removes the hook entries of every editor, and keeps the Undo data.
   If an older version folder of the extension is still next to the installed one in the editor's extensions folder
   (as during an update or downgrade), the uninstall step leaves the hook entries alone. Run **Remove Hooks From All
   Folders** first if you want them gone.
4. Optionally delete `~/.claude-review/` (see "Storage").

## Development

```sh
npm run build      # bundle src/ into dist/ with esbuild
npm test           # unit tests (vitest)
npm run test:int   # integration tests in VS Code (@vscode/test-electron)
npm run package    # create claude-review-<version>.vsix
```
