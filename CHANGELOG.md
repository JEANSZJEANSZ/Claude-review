# Changelog

## Unreleased

- The `Claude Review` tab is now a full review page: every change as a red / green diff with real Undo / Keep
  buttons, per-file Open in Editor / Undo File / Keep File, and a floating bar with previous / next, `i/N`,
  Undo All and Keep All. Keyboard: `Ctrl+Alt+Y` / `Ctrl+Alt+N` / `Alt+F5` inside the page.
- In the inline diff editor: `Undo` / `Keep` pills showing the shortcuts (`claudeReview.controls`: `pills`,
  default, `pillsAndBar` or `codelens`; pill colors themable), title-bar Previous / Next Change, Undo All,
  Keep All, and a `Claude i/N` status item.
- After Accept / Reject the review jumps to the next change, then the next file, then "All changes reviewed.".
- Changes made through the `Bash` tool are now tracked via a private shadow-git snapshot taken before the first `Bash` call of a turn (`claudeReview.trackBash`, default on). Existing installs pick up the new `PreToolUse` matcher on activation, or by running Enable again.

## 0.1.0

First packaged release.

- Batch review of Claude Code file edits (`Write`, `Edit`, `MultiEdit`, `NotebookEdit`) in VS Code and Cursor.
  Pending changes accumulate across prompts until reviewed.
- Review tab that opens when Claude finishes a turn with pending changes (`claudeReview.openOverviewOnStop`).
- Sidebar `Changes` tree with per-file and Accept All / Reject All actions, and Explorer file decorations.
- Inline diff editor with per-hunk Accept / Reject lenses and hover links, editor-title file actions, and
  previous / next hunk navigation. Inline mode is applied while review tabs are open and restored on close.
- Keybindings for hunk and file accept / reject and hunk navigation.
- Enable / Disable per workspace, with a preview of the `.claude/settings.local.json` change before writing.
- Stale-review Unlock after 30 minutes without Claude activity.
- Baselines and state stored under `~/.claude-review/`; nothing is written into the repository.
- Known limitation (0.1.0): changes made through the `Bash` tool are not tracked.
