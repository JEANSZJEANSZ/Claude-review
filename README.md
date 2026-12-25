# Claude Reviewer

Claude Reviewer is an independent project that works with Claude Code. It is not made or endorsed by Anthropic.

**Review, keep or undo every change that Claude Code makes, in VS Code.**

Claude Code writes its edits straight to your files. Claude Reviewer waits until Claude has finished, then shows every
change in one tab. You keep or undo single changes, whole files, or everything at once. You don't need git for this.

## Features

- **Review tab.** Opens when Claude finishes, with every changed file as a colored diff. **Undo** and **Keep** on each
  change, each file, or all of them.
- **History.** Go back to how your files were before any recent prompt, even for changes you already kept. A restore can
  be undone.
- **Shell commands count too.** Files that Claude changes with Bash or PowerShell are in the review, not only its direct
  edits. This needs `git` on your `PATH`; your own repository is not touched.
- **In the Claude sidebar.** Keep All, Undo All and the list of changed files appear next to the Claude Code chat.
- **Inline diff.** Open a file in the editor, change the code yourself, and keep or undo change by change.
- **Edit with Claude.** Select code, press `Alt+I` or right-click and choose **Edit with Claude**, and type what to change in
  the box above the code. The change waits in the review like any other. **Fix with Claude** in the light-bulb menu does
  the same for an error or warning.
- **Commit messages.** The ✨ button in Source Control writes a commit message with your Claude Code login. It never
  commits.

## Install

You need VS Code 1.90 or newer, [Claude Code](https://claude.com/product/claude-code), and
[Node.js](https://nodejs.org) on your `PATH`.

1. In VS Code, open **Extensions** (`Ctrl+Shift+X`), search for **Claude Reviewer** by JEANSZJEANSZ and click **Install**.
2. Open your project and run **Claude Reviewer: Enable for this Workspace** from the Command Palette (`Ctrl+Shift+P`).
   It shows what it adds to `.claude/settings.local.json` and asks before it writes.

**No changes show up?** Run **Claude Reviewer: Check Setup**. It says what works on this machine and what is missing.
On a remote server, the extension must be installed on the server too, through VS Code's Remote - SSH.
More problems: [troubleshooting](https://github.com/JEANSZJEANSZ/Claude-reviewer/blob/main/docs/troubleshooting.md).

VS Code updates the extension for you.

**Without the Marketplace:** download [claude-reviewer-latest.vsix](https://claude-review.pages.dev/claude-reviewer-latest.vsix),
then in **Extensions** click `...` and choose **Install from VSIX...**. This copy checks for updates itself and tells you
when there is a new version.

## Use it

1. Ask Claude Code to change something. Reviewing is locked while Claude works.
2. When Claude finishes, the Review tab opens.
3. Keep or undo what you want.

**When you send the next prompt, the changes still in the review are kept automatically.** Undo what you don't want
first, or go back later with **History**. If you stopped Claude with Esc, its changes stay in the review.

| Action | Shortcut |
|---|---|
| Keep / undo this change | `Ctrl+Alt+Y` / `Ctrl+Alt+N` |
| Keep / undo this file | `Ctrl+Alt+Shift+Y` / `Ctrl+Alt+Shift+N` |
| Next / previous change | `Alt+F5` / `Shift+Alt+F5` |
| Edit the selected code with Claude | `Alt+I` (Mac: `Ctrl+Alt+J`) |

The file shortcuts work in the diff editor. The arrows above the diff go to the next or previous changed file. Closed the tab? Run **Claude Reviewer: Open Review Tab**.

## Settings

| Setting | Default | What it does |
|---|---|---|
| `claudeReview.openOverviewOnStop` | `true` | Open the Review tab when Claude finishes. |
| `claudeReview.trackBash` | `true` | Also track changes made by shell commands. |
| `claudeReview.showBinaryFiles` | `true` | List images and other binary files. |
| `claudeReview.history.maxTurns` | `20` | Prompts kept in the History per folder. `0` turns it off. |
| `claudeReview.history.maxMB` | `200` | Largest size of the History per folder. |
| `claudeReview.history.aiSummary` | `false` | One sentence about each prompt, written by Claude. |
| `claudeReview.storage.pruneDays` | `30` | Delete the stored data of folders not used for this many days. `0` turns it off. |
| `claudeReview.inlineEdit.model` | `sonnet` | Model for Edit with Claude and Fix with Claude: `haiku`, `sonnet` or `opus`. You can also choose it in the box (`Alt+M`). |
| `claudeReview.commitMessage.model` | `haiku` | Model for commit messages: `haiku`, `sonnet` or `opus`. |
| `claudeReview.update.mode` | `notify` | Only in the downloaded copy: `notify`, `auto` (install without asking) or `off`. |

The rest are in VS Code's settings under **Claude Reviewer**. Settings that decide what is tracked, shown, deleted or
installed count for all your projects: a project's own settings cannot change them. Only the two History limits can be set
per project.

## Privacy

- To undo changes, Claude Reviewer keeps copies of changed files, and the first 500 characters of each prompt, in
  `~/.claude-review` on your PC. Copies can include small git-ignored files such as `.env`.
  [What is stored and sent](https://github.com/JEANSZJEANSZ/Claude-reviewer/blob/main/docs/privacy.md).
- Claude Reviewer itself sends your code to Claude only when you use commit messages, Edit with Claude or Fix with Claude, or
  turn on History summaries. Commit messages and summaries leave out files that look like secrets by their name. An edit
  sends what you selected and up to 60 lines around it, from any file.
- Only the downloaded copy checks for updates itself: it reads a small file from `claude-review.pages.dev`.
- **Claude Reviewer: Clean Up Storage** shows and deletes what is stored.
- Data saved by older versions keeps working. If you go back to an older version, data saved by the newer one is left as
  it is, and you are asked to update.

## Good to know

- A program that writes files while a Claude shell command runs, such as a dev server, can show up as Claude's change.
- Ignored folders such as `node_modules`, and ignored files over 1 MB, are not tracked for shell commands.
- Before you uninstall, close the Review tabs. Uninstalling removes the hooks and leaves `~/.claude-review`.

How it works, storage and all known limits: [reference](https://github.com/JEANSZJEANSZ/Claude-reviewer/blob/main/docs/reference.md).

## Development

```sh
npm install
npm run build      # bundle src/ into dist/
npm test           # unit tests
npm run test:int   # tests in a real VS Code window
npm run package    # create claude-reviewer-<version>.vsix
npm run package:store   # the same for the Marketplace
```

Found a bug or have an idea? [Open an issue](https://github.com/JEANSZJEANSZ/Claude-reviewer/issues).
See [CONTRIBUTING](https://github.com/JEANSZJEANSZ/Claude-reviewer/blob/main/CONTRIBUTING.md). Security problems: [SECURITY](https://github.com/JEANSZJEANSZ/Claude-reviewer/blob/main/SECURITY.md).

## License

[MIT](https://github.com/JEANSZJEANSZ/Claude-reviewer/blob/main/LICENSE). Licenses of the code from other projects in the package:
[third-party notices](https://github.com/JEANSZJEANSZ/Claude-reviewer/blob/main/THIRD-PARTY-NOTICES.md).
