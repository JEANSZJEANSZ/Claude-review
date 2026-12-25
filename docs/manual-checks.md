# Manual checks

For a clean machine before a release. You need VS Code, Claude Code, Node.js, git, and an empty test folder.

- [ ] Install the VSIX. Open the test folder. The **Claude Reviewer** icon is in the activity bar.
- [ ] Run **Claude Reviewer: Check Setup** before Enable. It says the folder is not turned on.
- [ ] Run **Enable for this Workspace**. A preview opens. Choose **Write**.
- [ ] Run Check Setup again: `Result: no problems found.`
- [ ] Ask Claude to create two files. While it works, the status bar shows `Claude editing…`.
- [ ] When it finishes, the Review tab opens and shows both files.
- [ ] **Keep** one file and **Undo** the other. The undone file is gone from the folder.
- [ ] Ask Claude to change three places in one file. Keep one change and undo another.
- [ ] Ask Claude to delete a file with a shell command. Undo brings it back.
- [ ] Ask for a change, leave it, send a new prompt. The first change is no longer in the review.
- [ ] In **History**, restore to before a prompt, then **Undo restore**.
- [ ] Select code, press `Alt+I` (Mac: `Ctrl+Alt+J`), ask for a change. It appears in the review.
- [ ] Press the sparkle button in Source Control. A commit message fills the box. Nothing is committed.
- [ ] Press Esc while Claude works. The review unlocks (Claude Code 2.1.335 or later).
- [ ] Run **Disable for this Workspace** and choose **Delete**. The hooks are gone from `.claude/settings.local.json`.
- [ ] Uninstall the extension. No hook errors appear in the next Claude session.
