# Claude Review

Cursor-style batch review for changes made by Claude Code in VS Code and Cursor.

Claude Code writes its edits straight to disk. Claude Review lets Claude finish its whole task first, then
shows you every change across every file in one place. You accept or reject each hunk, each file, or
everything at once. Nothing needs git, and the review works in folders that are not repositories.

<!-- screenshot: review tab (the "Claude Review" page with per-change Undo / Keep) -->

<!-- screenshot: hunk view (inline diff with per-hunk Accept / Reject CodeLens) -->

## Features

- **Tracks Claude's file edits.** Changes made with Claude's `Write`, `Edit`, `MultiEdit` and `NotebookEdit`
  tools are recorded before they are applied. Pending changes accumulate across prompts until you review them.
- **Review tab.** When Claude finishes a turn with pending changes, a `Claude Review` tab opens showing every
  changed file (added, modified or deleted) as a diff: removed lines in red, added lines in green, line numbers
  and a few lines of context, with long unchanged stretches folded. Code is syntax-colored with your active
  color theme, the same way the editor colors it (files over 150,000 characters and lines over 1,000 characters
  stay plain, and new code is colored once Claude stops). Every change ends with real **Undo** and
  **Keep** buttons; each file has Open in Editor, Undo File and Keep File; a floating bar at the bottom has
  previous / next change, the `i/N` position, Undo All and Keep All. Inside the tab, `Ctrl+Alt+Y` keeps and
  `Ctrl+Alt+N` undoes the highlighted change, and `Alt+F5` / `Shift+Alt+F5` move between changes. After each
  Keep or Undo the next change is highlighted. The page updates in place as you or Claude change files. To edit
  code by hand, use Open in Editor. The tab opens once per completed turn, never while Claude is still working.
  Turn this off with the `claudeReview.openOverviewOnStop` setting. It opens as a tab in the current editor group.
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

1. Build the package (or use a `claude-review-0.1.0.vsix` you were given):

   ```sh
   npm install
   npm run package
   ```

   This produces `claude-review-0.1.0.vsix` in the project folder.

2. Install the `.vsix`:

   - **VS Code:** `code --install-extension claude-review-0.1.0.vsix`, or open the Extensions view, click
     `...` and choose **Install from VSIX...**.
   - **Cursor:** open the Extensions view, click `...` and choose **Install from VSIX...**.

3. Reload the window if prompted.

Requires `node` on PATH: the hooks run as `node …/dist/hook.js`.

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
   for confirmation before writing. It adds three hook entries (`UserPromptSubmit`, `PreToolUse`, `Stop`) and keeps
   every hook you already have.

Use **Claude Review: Disable for this Workspace** to remove only the extension's hook entries. If Enable created
the file and nothing else was added to it since, Disable removes the file again. Hooks are written
to `.claude/settings.local.json`, which is normally git-ignored, not to the shared `settings.json`.

### Multiple folders

- Enable lets you pick several folders at once. Folders that are not enabled yet are pre-checked.
- When some folders are enabled and others are not, the extension offers to enable the rest. Choose Don't Ask to stop the offer.
- If a Claude session started in one folder edits files in another open folder, those edits show under the folder that owns the file. That folder also locks while Claude runs.
- Bash changes in other open folders are tracked too, when `claudeReview.trackBash` is on.
- Not covered: a Claude session started in a folder that is not a workspace folder, and is not inside one, gets no hooks.

## Keybindings

| Command | Keybinding | Context |
|---|---|---|
| `claudeReview.acceptHunk` | `ctrl+alt+y` | `claudeReview.fileHasHunks && !claudeReview.running` |
| `claudeReview.rejectHunk` | `ctrl+alt+n` | `claudeReview.fileHasHunks && !claudeReview.running` |
| `claudeReview.acceptFile` | `ctrl+alt+shift+y` | `claudeReview.fileHasHunks && !claudeReview.running` |
| `claudeReview.rejectFile` | `ctrl+alt+shift+n` | `claudeReview.fileHasHunks && !claudeReview.running` |
| `claudeReview.nextHunk` | `alt+f5` | `claudeReview.fileHasHunks && !claudeReview.running` |
| `claudeReview.prevHunk` | `shift+alt+f5` | `claudeReview.fileHasHunks && !claudeReview.running` |

Other commands (in the Command Palette): Accept All, Reject All, Open Review Tab, Show Changes, and Unlock
Stale Review. Rebind keys in
**Keyboard Shortcuts** as usual.

## How it works

- Claude Code calls `hook.js` (shipped in the extension) on `UserPromptSubmit`, `PreToolUse` and `Stop`.
- Before the first edit to a file in a review cycle, the hook saves that file's original content as a
  **baseline**. Later edits never overwrite the baseline, so each review compares against the state before
  Claude first touched the file.
- The extension diffs each baseline against the file on disk. Accepting a hunk moves the baseline toward the
  current file. Rejecting a hunk moves the file back toward the baseline, through the editor where possible so
  Ctrl+Z undoes the reject.
- A file is pending while its baseline and current content differ. When everything is resolved, the baseline is
  deleted.

### Where data is stored

Everything lives outside your project, under `~/.claude-review/` (on Windows, `%USERPROFILE%\.claude-review\`).
Each workspace has its own folder, named by a 16-character hash of the project directory:

```
~/.claude-review/<project-hash>/
  baselines/<file-hash>.json   one per pending file: original content and encoding
  state.json                   { running, updatedAt }
  config.json                  { trackBash }, written by the extension
  shadow.git/                  private snapshot repo for Bash tracking
  hook.log                     hook errors, if any
```

Set the `CLAUDE_REVIEW_HOME` environment variable to use a different base folder. Nothing is written into your
repository, and no git commits or `.gitignore` changes are made.

### Shell (Bash / PowerShell) tracking

Edit, Write, MultiEdit and NotebookEdit are captured exactly, just before they run. Changes made through the
`Bash` tool, or the `PowerShell` tool Claude Code uses on Windows (`sed`, `rm`, `Remove-Item`, `mv`, code
generators), cannot be seen in advance, so just before the first shell call
of a turn the hook takes a snapshot of your project in a private git repository at
`~/.claude-review/<project-hash>/shadow.git` (your own `.git` is never touched, and `.gitignore` is honored;
`.git/info/exclude` is not).
When Claude stops, every file that differs from the snapshot and has no baseline yet gets one, so it shows up in
the review; a deleted file shows up as deleted, so Undo restores it. Turns that never run a shell pay nothing.

- Files you change yourself during Claude's turn are captured as well.
- Projects with more than 20,000 non-ignored files are skipped, as is a machine without `git`; either is logged
  once to `hook.log` and retried after an hour.
- Nested git repositories are not tracked (their contents are skipped).
- Turn it off with the `claudeReview.trackBash` setting. The extension mirrors it to `config.json` in the
  storage folder, which the hook reads.
- Upgrading: the hook now listens to `Bash` and `PowerShell` too. Enabled workspaces are refreshed on extension activation; if a
  workspace still shows no shell changes, run **Claude Review: Enable** again.

### Stale review and Unlock

The hook marks `running` while Claude works and clears it on `Stop`. If Claude crashes or is killed mid-turn,
the flag can stay set and block Accept and Reject. After 30 minutes without activity, the status bar shows
`Claude Review: locked (stale)`; clicking it asks to confirm and then unlocks. You can also run
**Claude Review: Unlock Stale Review** from the Command Palette (it is only offered while the review is stale).
Unlock clears the running flag only; it does not change any file.

## Limitations

- **JSONC settings files are refused.** If `.claude/settings.local.json` contains comments or trailing commas,
  Enable stops with an error and does not modify the file. Fix the file to plain JSON, then run Enable again.
- **Requires `node` on `PATH`.** The hooks run as `node …/dist/hook.js`.
- **Binary and non-UTF-8 files** get file-level Accept / Reject only, with no hunks.
- **Conflict rule: Claude wins.** There is no merge. If you edit a pending file, your edits appear as part of
  the pending diff.
- **Inline diff settings are global.** See "Inline diff editor settings" above. Windows coordinate: the settings
  are restored when the last window with a review tab closes it (or is closed). If VS Code crashes, or the
  extension is disabled or uninstalled while a review tab is open, `diffEditor.renderSideBySide` and
  `diffEditor.codeLens` may stay changed. To reset them, delete both keys from your user settings. To avoid this,
  close review tabs before disabling or uninstalling. A change you make to either setting during a review is kept.

## Uninstall

1. Close any open review tabs, so the two `diffEditor` settings are restored (see Limitations).
2. Run **Claude Review: Disable for this Workspace** in each workspace where you enabled it. This removes the
   hook entries from `.claude/settings.local.json`. Do this first, while the extension is still installed.
3. Uninstall the extension from the Extensions view (or `code --uninstall-extension MarqoChocolate.claude-review`).
4. Optionally delete `~/.claude-review/`.

## Development

```sh
npm run build      # bundle src/ into dist/ with esbuild
npm test           # unit tests (vitest)
npm run test:int   # integration tests in VS Code (@vscode/test-electron)
npm run package    # create claude-review-<version>.vsix
```
