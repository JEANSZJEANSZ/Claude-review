# Changelog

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
