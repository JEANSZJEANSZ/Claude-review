# Changelog

## 1.0.2

- Fixed: if you uninstalled the old Claude Review and reloaded the window before you installed Claude Reviewer, the next
  start of VS Code turned Claude Reviewer off in your projects. It now turns itself on again there. If VS Code was closed
  in between, run **Claude Reviewer: Enable for this Workspace** once in each project.

## 1.0.1

- The extension is now called **Claude Reviewer**, because another extension in the Marketplace has the old name. Its ID is
  `JEANSZJEANSZ.claude-reviewer`, so VS Code installs it next to the old one. Click **Remove Old Copy** when it asks. Your
  changes in review, History, settings and enabled projects stay.
- Fixed: long lines in the Review tab were cut off at the edge. Each file now has a sideways scrollbar, also
  `Shift` + mouse wheel. Line numbers and the Undo and Keep buttons stay in place.

## 1.0.0

The first stable version. It holds everything that was planned as 0.8.0 and 0.9.0, which were not published.

### Edit with Claude

- New: **Edit with Claude**. Select code, press `Alt+I` (Mac: `Ctrl+Alt+J`) or use the right-click menu, and type what to
  change in the box that opens above the code. Without a selection, the current line is used. The file is saved and the
  change waits in the review like every other one. Undo brings back the file as it was. The next prompt does not keep the
  change for you.
- If you type in the file, or Claude Code starts working, while the answer is on its way, nothing is changed. **Copy Answer**
  gives you the text.
- New: **Fix with Claude** in the light-bulb menu of an error or warning. It works like Edit with Claude.
- New commands **Next Changed File** and **Previous Changed File**, also as arrows above the diff.
- Choose the model in the box: click the gear in its title or press `Alt+M` (Mac: `Ctrl+Alt+M`). The choice, Haiku, Sonnet
  (default) or Opus, is remembered in the new setting `claudeReview.inlineEdit.model`. Edits use your Claude Code login and
  its limits.
- Fixed: Disable could leave an empty `.claude/settings.local.json` behind, and **Don't Ask** could be forgotten, when VS
  Code was slow to save the extension's state.
- Changes recorded by a version before 0.6.0 are no longer kept by the next prompt. They stay in the review until you keep
  or undo them.

### Security, Linux and macOS

- Security: a downloaded project can no longer choose where updates come from, run its own programs when a commit message
  is written, or delete other projects' History through its settings.
- These settings now count for all your projects, and a project's own settings cannot change them: `trackBash`,
  `showBinaryFiles`, `snapshotBudgetSeconds`, `storage.pruneDays`, `commitMessage.model`, `inlineEdit.model` and
  `update.*`. If you set one of them in a project, set it in your user settings.
- Security: a program in the project folder named like `git.exe` is no longer started, and Enable and Undo no longer
  write through a link that leads outside the project.
- Linux and macOS: a project opened through a symbolic link now shows its changes, and only you can open the folder with
  the saved copies. Changes and History that an older version saved for a project opened through a link are not shown any
  more: review them before you update. They stay on the disk, and **Clean Up Storage** can delete them.
- With only the Claude Code command-line tool installed, Esc and API errors now end the turn right away.
- Check Setup shows the account and the storage folder.
- An update is only installed when the download can be checked against its sha256.
- Data saved by versions back to 0.4.1 is tested and keeps working. If you go back to an older version, data saved by a
  newer one is not changed or deleted, and you are asked to update.
- Fixed: the Review tab shortcuts on a Mac, and files with unusual names in the Review tab.
- Ada, Gnuplot, Nginx and Racket files are shown without colors, because the license of their grammars does not allow
  them in this package.
- The package now includes the licenses of the code from other projects that it contains.
- New guides: [troubleshooting](https://github.com/JEANSZJEANSZ/Claude-reviewer/blob/main/docs/troubleshooting.md) and
  [privacy](https://github.com/JEANSZJEANSZ/Claude-reviewer/blob/main/docs/privacy.md).
- Fixed: Accept and Reject in the hover did not work for a file with a bracket in its name.
- Fixed: **Undo restore** did nothing when the end of an earlier prompt was never reported, for example after its terminal
  was closed.
- Fixed on Windows: a file that a shell command replaced (`copy`, `mv`) by another one of the same size and the same second
  was not noticed.
- Fixed: Undo failed for a file that Claude replaced by a folder.

## 0.7.1

- New command **Claude Review: Check Setup**. It tests Node.js, Git, the storage folder and the hooks on this machine,
  records two changes in a throwaway folder, and says in plain words what is missing. Use it where no changes show up,
  for example on a remote server.
- Fixed on macOS: in a project that was new to Claude Review, new changes, notices and History entries could stop showing
  up until the window was reloaded.
- Fixed on Linux: after Enable, the welcome view could still show the Enable button.

## 0.7.0

- New: **History**. Go back to the files as they were before an earlier prompt, also when the changes came from a shell
  command or were already kept. The Review tab and the tree list each prompt that changed files, with **Show changes** and
  **Restore**. History starts with your first prompt after the update.
- **Restore** first says which files change, which are deleted and which may have other edits; you can leave those out.
  It saves your current files first, and **Undo restore** brings them back. A file with unsaved changes is left alone.
- The Review tab shows the last prompt above the files, and stays open while its History section is open.
- New settings: `claudeReview.history.maxTurns` (20 prompts; 0 turns History off), `claudeReview.history.maxMB` (200) and
  `claudeReview.history.aiSummary` (off): one sentence from Claude about what each prompt changed. It sends the diff to
  Claude and uses your limits.
- The first 500 characters of each prompt are now stored under `~/.claude-review`, together with the copies.
- Disable and Clean Up Storage ask before they delete a folder's History.
- Undo of a deleted script keeps it executable (Linux, macOS).
- Fixed: the review stopped working when a changed file was replaced by a folder.
- Fixed: right after a prompt that changed many files, Keep All could take many seconds, because the Review tab was still
  coloring the code. Coloring now pauses while you keep, undo or restore.
- A new Review tab shows a progress bar until all its code is colored, instead of showing plain code first. Coloring is
  faster: it stops at the last line the tab shows.

## 0.6.1

- Fixed: Undo could delete a file of yours after a shell command replaced it (as `sed -i` does), if the file was ignored
  by git and larger than 1 MB, in an ignored folder, or beyond the limit of 2,000 ignored files. Such a file is no
  longer shown as added.
- Fixed: Undo could delete a file you made, or write old text over a file you saved, while the snapshot before a shell
  command was still running.
- Fixed: after a shell command, Undo could write back an older version of a file that another program had locked.
- Fixed: in projects with a `.gitattributes`, or with global git attributes that convert files, Undo of a shell change
  could change line endings, or replace a Git LFS file with its pointer text. Copies now hold the exact bytes. The first
  shell command after the update can take longer in these projects, and in every project with git older than 2.42.
- Fixed: Undo of a changed symbolic link could overwrite the file it points to. Such links are no longer shown.
- **Keep All** no longer takes seconds with many files: 200 files took 2 to 4 seconds in a test, now 0.1. It keeps the
  changes you see; one that arrives at that moment stays pending.
- With Claude Code 2.1.335 or later, the review unlocks as soon as you press Esc, a turn ends with an API error, or you
  close or clear a session while Claude works. So Undo works at once. The interrupted turn's changes stay pending, as
  before. Existing projects get the three new hook entries (`Interrupt`, `StopFailure`, `SessionEnd`) when the extension
  starts. With older versions the review still stays locked after Esc. The version of the Claude Code extension in this
  editor counts; with only the Claude Code CLI, the rules for older versions apply.
- Two Claude sessions in one folder: interrupted changes of one session are no longer kept because the other session
  ended normally. With Claude Code 2.1.335 or later, the folder also stays locked until both have ended their turn; a
  session that shows no sign of life for 30 minutes no longer counts.
- Two Claude sessions that change the same file: a prompt in one session no longer keeps the file while the other session
  is still working or was interrupted. Before, that session's change could not be undone any more.
- An edit that waited for your permission for more than 30 minutes (up to a day) can be undone, also when another session
  ended its turn in the meantime.
- An editor without the Claude Code extension no longer removes the `Interrupt`, `StopFailure` and `SessionEnd` hook
  entries that another editor added.
- Two Claude sessions in one folder: a prompt or the end of a turn in one session no longer loses the shell changes of a
  command that the other session is still running, and they are recorded for the right session. When the commands of both
  overlap, a change goes to the session whose command started first. Another open folder that both sessions changed stays
  locked until both are done.
- An edit that a background subagent makes after Esc, or after the turn ended, is recorded. Before, its Undo data could
  be deleted before the edit landed.
- **Unlock Stale Review** keeps the crashed turn's changes pending at the next prompt. It also works after the PC's
  clock was set back, and says so when it does nothing because Claude is active.
- Fixed: a prompt sent while the previous turn was still being closed could leave the review unlocked during the new
  turn.
- Disable no longer deletes pending changes it did not ask about: changes saved after its check, or saved changes it
  could not read.
- A copy that is saved while auto-prune, Clean Up Storage or Disable deletes the folder is no longer lost: the delete is
  cancelled, unless you confirmed deleting pending changes.
- Auto-prune now also removes the stored data of a project whose last turn crashed, once it has not been used for
  `claudeReview.storage.pruneDays` days and nothing is pending.
- Compact Storage stops as soon as Claude needs the folder, so shell changes are much less often missed because of it.
  It also leaves a repo alone while git is still indexing it.
- Compact Storage no longer refuses a folder because of a shell call that was interrupted more than a day ago.
- New files made by shell commands now mostly show as added on disks that store times in steps of 1 or 2 seconds. One
  made in the first 2 seconds of a command may not. The first shell command on such a disk takes about 2 seconds longer.
- The creation-time test is stricter, so Undo does not delete an old file by mistake: it also rejects drives whose
  creation time changes when a file is written, and network shares whose clock is ahead of your PC's when tested. Every
  disk is tested once more after the update.
- Where the creation-time test is refused, it runs once an hour instead of on every shell command.
- A test file (`.claude-review-probe-...`) left in a project by a stopped hook is usually removed by a later shell
  command.
- The Review tab no longer keeps the content of large binary files in memory after Keep, or after a failed Undo.
- Uninstalling now also removes this editor's hook entries when its extensions folder is reached through a link (a
  junction or symlink). Before, they stayed.
- **Disable for this Workspace** on several folders names the folders it left alone because Claude is running there.
- Fixed (Windows): Clean Up Storage in one window could freeze the Review tab of another window that had the same folder
  open.
- Linux: the Review tab no longer misses the start or end of a turn. This could happen with VS Code older than 1.144.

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
