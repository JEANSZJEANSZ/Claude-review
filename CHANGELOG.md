# Changelog

## 0.6.0

- Removed: the **✨ Commit message** button in the Review tab. The ✨ button in the Source Control title bar stays.
- Two Claude sessions in one folder: a new prompt in one session no longer keeps the other session's pending changes.
  Changes saved by 0.5.0 or older (no session id) follow the old rule. A new chat and `/clear` also start a new
  session, so an older chat's changes stay in the Review tab until you click Keep or Undo.
- After Esc, or a prompt sent while Claude is still working, that turn's changes stay pending until the first prompt
  after a turn that ends normally. This also holds after several interruptions in a row.
- **Disable for this Workspace** now also deletes the folder's Undo data. With changes pending it asks first (Delete,
  Keep data or Cancel); with nothing pending it deletes the data without asking.
- Storage that has not been used for `claudeReview.storage.pruneDays` days (default 30), and has no pending changes,
  a running turn or an open window, is pruned when the extension starts, at most once a day. `0` turns it off.
- New: **Claude Review: Clean Up Storage** lists the stored folders (size, last use, pending changes) and deletes or
  compacts the ones you pick. See "Storage" in the README.
- New: **Claude Review: Remove Hooks From All Folders** removes the hook entries from every enabled folder and keeps
  the Undo data.
- Uninstalling the extension removes this editor's hook entries. Cursor: not confirmed yet.
- The hook no longer shows errors when the extension folder has been deleted.
- On a file system without reliable creation times, new files made by shell commands are not shown as added, and a
  notice says so.
- Undo no longer asks you to try again when VS Code has only reloaded the file.
- After an update, the extension re-points the hook entries of known projects that are not open, a few seconds after
  the editor starts. A project that was too slow to read is tried once more a minute later. Until then those projects
  are not recorded.
- The uninstall step leaves the hooks alone when another version folder of the extension sits next to the installed
  one (an update or downgrade).
- Compact Storage locks one repo at a time and stops when Claude starts; a call that cannot get the lock leaves a
  notice instead of missing shell changes silently.
- **Remove Hooks From All Folders** skips folders where Claude is running. Disable checks again after its questions: a folder where Claude started meanwhile keeps its hooks and data, and a message says so.
- Clean Up Storage confirms pending changes and open windows separately.
- Commit message: a clear error when `claudePath` does not point to a runnable CLI, and quoted
  entries in `PATH` are understood.

## 0.5.0

- New: **Generate Commit Message with Claude.** The ✨ button in the Source Control title bar, and the **✨ Commit message** button in the Review tab header, write a commit message and fill the commit box. The extension never commits. It uses your Claude Code login through the `claude` CLI (Haiku by default), and follows Conventional Commits when the repository's recent subjects use it. See "Commit messages" in the README.
- New settings: `claudeReview.commitMessage.model` (`haiku`, `sonnet` or `opus`; default `haiku`), `claudeReview.commitMessage.body` (default on; adds a bulleted body) and `claudeReview.commitMessage.claudePath` (machine scope; empty by default, meaning the Claude Code extension's binary, then `claude` on PATH).
- Asks before replacing a message already in the commit box. You can cancel while it writes.
- Lock files, minified files and binary files are left out of the diff sent to Claude, and `.env` files and key or credential files (such as `*.pem`, `id_rsa` or `.npmrc`) send only their name. See "Privacy" in the README.

## 0.4.1

- Pending changes are now kept automatically when you send Claude a new prompt, like Cursor's review: the Review tab, the `Changes` view and the status bar normally show only the latest prompt's changes. Undo what you don't want before sending the next prompt. This is always on; there is no setting.
- Changes the previous turn made in other open folders (routed edits, shell changes in sibling folders) are kept the same way. Other pending changes in those folders, and folders another Claude session is using right now, are left alone. In the session's own folder every pending change is kept.
- After Esc (Claude Code reports no end for an interrupted turn), the interrupted turn's changes are not auto-kept: they stay pending and show with the next prompt's changes, so you can still Undo them. This includes changes it made in other open folders; those are kept by the first prompt after a turn that ends normally. The same holds while another Claude session is mid-turn in the same folder.
- Files on disk are never changed by the automatic keep; only the saved "before" copies are deleted. `hook.log` records `auto-kept N pending file(s) from the previous prompt`, and any copy that could not be deleted (it stays pending).

## 0.4.0

- Shell changes are now captured per call: only files that change while one of Claude's shell commands runs are counted. Files you save yourself in the editor during that time are skipped. While a background shell call (or a call Claude Code reports no end for) is still open, every change since it started is counted, until it ends or the turn ends.
- File-writing MCP tools (names containing write, edit, create, move, rename, delete, file or patch) are captured like shell commands. Tool calls made by subagents are captured too.
- Git repos nested inside other inner repos, and repos created during a turn, are now tracked. When Claude runs `git init` in a folder that already had files, those files are never shown as added, so Undo never deletes them: a file in the folder's snapshot keeps its old content, and one the snapshot did not hold (for example one the outer .gitignore ignores) is not tracked.
- A file a shell command adds shows as added only when it was created during that command (by file creation time). Older files that merely appear, for example after a .gitignore edit stops ignoring them, are not shown as added. A renamed file (`mv a b`) shows only as a deletion of the old path. Where the file system reports no creation time (some Linux setups), or a tool backdates it (macOS `tar`/`unzip`/`cp -p`/`rsync -a`, Windows `robocopy /COPY:T`), new files from shell commands may not show as added.
- Small gitignored files (up to 1 MB, for example .env) changed by a shell command are now captured, at most 2,000 per snapshot. Ignored folders such as node_modules are still skipped. An ignored file that grows past 1 MB stops being tracked.
- A warning appears when shell changes may have been missed (snapshot timed out, too many files, still indexing). It has Show Log, Don't Show Again (for that folder) and Dismiss.
- After a snapshot times out, indexing continues in the background, so the next turn is faster.
- New setting `claudeReview.snapshotBudgetSeconds` (default 20): the longest time a snapshot may take.
- Binary files are grouped in a collapsed "Binary files (N)" section at the bottom. They are still tracked and can be undone. New setting `claudeReview.showBinaryFiles` (default on); turn it off to hide them. When hidden, the Review tab says how many hidden binary files are pending.
- Enable closes its own preview tabs after you confirm. If an open editor blocks the write, it says "Close any editor showing .claude/settings.local.json and run Enable again".
- Enabled workspaces get two more hook entries (`PostToolUse` and `PostToolUseFailure`, so a failed shell call is closed at once too). They are refreshed on activation; if shell changes still don't show, run Enable again.

## 0.3.2

- Files Claude creates or changes with Bash are now detected when the opened folder holds other git repos (for example a folder with a frontend and a backend repo). Each inner repo is snapshotted on its own and uses its own .gitignore.
- A snapshot that times out no longer blocks the next ones for 5 minutes.

## 0.3.1

- Enable can now pick several folders at once. Folders that are not enabled yet are pre-checked.
- Claude Review offers to enable the remaining folders when only some are enabled. Don't Ask turns the offer off.
- A Claude session started in one folder can now edit files in another open folder. Those edits show under the owning folder, which also locks while Claude runs.
- Bash changes in other open folders are tracked too, when trackBash is on.

## 0.3.0

- The Review tab is back to the read-only diff view; the editable editors of 0.2.x are removed. To edit, use Open in
  Editor.
- Keep and Undo now move to the next item below, top to bottom. Binary files are included: each gets its own stop.
- Files whose only difference is CRLF vs LF line endings are no longer listed as changed, and lines that differ only
  in line ending count as unchanged.
- Claude Review checks for new versions and offers to install them. Run Claude Review: Check for Updates, or set
  claudeReview.update.mode.
- The extension ID is now MarqoChocolate.claude-review. Uninstall the old local.claude-review once.

## 0.1.4

- Review tab: after Keep or Undo, the next change below is highlighted, top to bottom. This also applies to
  Keep File / Undo File, including on binary files, which before jumped back to an unrelated change.
- Review tab: a change taller than the window now scrolls to its Undo / Keep buttons instead of its middle.
- Review tab: the previous / next buttons in the bottom bar show arrow icons instead of text characters.
- Review tab: next on the last change goes back to the first, and previous on the first goes to the last.
  `Alt+F5` / `Shift+Alt+F5` wrap the same way.
- `npm run package` now builds the extension first, so a package never contains stale code.

## 0.1.0

First packaged release.

- Batch review of Claude Code edits in VS Code and Cursor. Pending changes accumulate across prompts until
  reviewed; Claude's edit always wins (no merge).
- Tracks Claude's file tools (`Write`, `Edit`, `MultiEdit`, `NotebookEdit`) exactly, and files changed through
  the `Bash` tool or the `PowerShell` tool (Windows) via a private shadow-git snapshot taken before the first
  shell call of a turn (`claudeReview.trackBash`, default on). Deleted files can be restored with Undo.
- `Claude Review` tab, opened when Claude finishes a turn with pending changes
  (`claudeReview.openOverviewOnStop`): every change as a red / green diff, syntax-colored with your active
  theme, with Undo / Keep per change, Open in Editor / Undo File / Keep File per file, and a floating bar with
  previous / next, `i/N`, Undo All and Keep All. Keyboard inside the page: `Ctrl+Alt+Y`, `Ctrl+Alt+N`,
  `Alt+F5` / `Shift+Alt+F5`. Opens as a tab in the current editor group.
- `Claude Review` view inside Claude Code's sidebar, next to the chat, while changes are pending:
  `N Files · Undo All · Keep All · Review` and the changed files with `+added −removed` counts.
- Inline diff editor with per-change Accept / Reject CodeLens and hover links, editor-title Previous / Next
  Change, Undo All, Keep All, Accept File, Reject File, and a `Claude i/N` status item. After Accept / Reject
  the review jumps to the next change, then the next file. Inline mode is applied while review tabs are open
  and restored on close.
- Sidebar `Changes` tree with per-file and Accept All / Reject All actions, and Explorer file decorations.
- Enable / Disable per workspace, with a preview of the `.claude/settings.local.json` change before writing.
- Stale-review Unlock after 30 minutes without Claude activity.
- Baselines and state stored under `~/.claude-review/`; nothing is written into the repository.
