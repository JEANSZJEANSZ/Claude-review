# Troubleshooting

Find the entry that matches what you see.

**First step for most problems:** open the Command Palette (`Ctrl+Shift+P`, Mac: `Cmd+Shift+P`) and run
**Claude Reviewer: Check Setup**. It runs the hooks in a throwaway folder and writes a report. The report is in the
**Output** panel, under **Claude Reviewer**. It does not call Claude and does not change your project. Lines that start
with `[PROBLEM]` also say what to do.

- [No changes show up](#no-changes-show-up)
- [The review stays locked](#the-review-stays-locked)
- [Node.js was not found](#nodejs-was-not-found)
- [Git was not found, or shell changes are missing](#git-was-not-found-or-shell-changes-are-missing)
- [A remote server (Remote - SSH)](#a-remote-server-remote---ssh)
- [A container](#a-container)
- [Enable does not work](#enable-does-not-work)
- [Restore leaves a file alone](#restore-leaves-a-file-alone)
- [Commit message or Edit with Claude: CLI not found](#commit-message-or-edit-with-claude-cli-not-found)
- [Still stuck](#still-stuck)

## No changes show up

Claude edited files, but the review is empty. Run Check Setup and find the message.

| Message in the report | What to do |
|---|---|
| `Claude Reviewer is not turned on for this folder.` | Run **Claude Reviewer: Enable for this Workspace**. |
| `The hooks belong to another version or another editor.` | Run Enable again. |
| `All Claude Code hooks are switched off ("disableAllHooks" in a Claude Code settings file).` | Remove `disableAllHooks` from that file. It can be `.claude/settings.local.json` or `.claude/settings.json` in the project, or `settings.json` in your Claude Code folder. |
| `.claude/settings.local.json cannot be read (...)` | Correct that file. It must be plain JSON, without comments. |
| `Claude has not used the hooks in this folder yet.` | Start a new Claude Code session in exactly this folder, on this machine. Send a prompt that changes a file. |
| `The storage folder cannot be written (...)` or `The saved copies of this folder cannot be written.` | Make your user the owner of the `.claude-review` folder in your home folder, with everything in it. |
| `Trial run: a file edit was not recorded` | Fix the other problems first. If there are none, [report it](#still-stuck). |

If the report has no problem:

- **You sent a new prompt.** Changes that were still in the review are kept at the next prompt. Look under
  **History** in the Review tab to see them or to restore.
- **Claude ran in another folder.** A session that was started in a folder that is not open in VS Code, and is not
  inside an open one, is not recorded.
- **The file is binary.** It is listed in a collapsed **Binary files** group. With
  `claudeReview.showBinaryFiles` off, it is hidden.
- **A shell command made the change.** See [shell changes](#git-was-not-found-or-shell-changes-are-missing).

## The review stays locked

You see `Claude is still working — wait until it finishes.`, or `Claude editing…` in the status bar.

This is normal while Claude works. If Claude has finished or was stopped:

- **You pressed Esc, or Claude showed an API error.** Claude Code 2.1.335 or later reports this, and the review
  unlocks at once. The version of the Claude Code extension counts; without the extension, that of the command-line tool. Older versions do not. The review unlocks when the next turn in this folder ends normally, or
  when you unlock it.
- **Claude crashed or was closed.** After 30 minutes without activity the status bar shows
  `Claude Reviewer: locked (stale)`. Click it and choose **Unlock**. You can also run
  **Claude Reviewer: Unlock Stale Review**. The command is only listed while the review is stale. Unlock does not
  change your files.
- **You see `Claude Reviewer: still locked, because Claude is active.`** Claude did something in the meantime. Wait
  until it finishes.

`Claude is running in this folder; try again when it stops.` is the same lock, seen by Disable and Clean Up Storage.

## Node.js was not found

Check Setup says `Node.js was not found. Claude Reviewer cannot see any change without it.`, or `Node.js is too old`
(version 18 or newer is needed). The hooks are run by `node`.

1. Install [Node.js](https://nodejs.org) on the machine where Claude Code runs.
2. Close VS Code completely and open it again. On a remote server, run
   **Remote-SSH: Kill VS Code Server on Host** and connect again.
3. Run Check Setup again.

If `node --version` works in a terminal but Check Setup still fails, VS Code does not know the folder of `node`. A
restart, or a Node.js installed for all users, usually helps.

## Git was not found, or shell changes are missing

Direct edits are shown without git. Changes by shell commands (`rm`, `mv`, code generators) need it.

- `Git was not found. Changes made by shell commands are not shown; direct edits still are.` Install git, then
  restart VS Code as above.
- After git was missing, or a project had too many files, shell tracking in that folder is off for 1 hour. To start
  at once, delete `shadow-skip.json` in the folder's [storage folder](storage-format.md#which-folder-is-mine).
- A warning starts with `Claude Reviewer may have missed shell changes in`. **Show Log** opens the details.
  - `snapshot ... timed out`: the project is large. Git goes on in the background, so the next turn is faster. You
    can raise `claudeReview.snapshotBudgetSeconds` (at most 50).
  - `files is over the limit of 20,000`: add build output and dependencies to `.gitignore`.
- `Changes by shell commands are not shown, because the setting claudeReview.trackBash is off.` Turn it on.

Some shell changes are never shown, for example in ignored folders. See
[Known limits](reference.md#known-limits).

## A remote server (Remote - SSH)

Claude Reviewer must be installed **on the server**, not only on your PC.

1. Connect to the server with Remote - SSH.
2. In that window, install the extension: **Extensions**, `...`, **Install from VSIX...**.
3. On the server, install Node.js, and git if you want shell changes.
4. Run Enable, then Check Setup, in the same window. The report's first title shows `remote:` and the kind of
   connection.

The copies are stored on the server, in `~/.claude-review` of the account that VS Code and Claude Code use. Run both
with the same account, or they use different folders.

## A container

Install Claude Reviewer, Claude Code, Node.js and git inside the container, then run Enable and Check Setup there.

- `~/.claude-review` is inside the container. It is lost when the container is rebuilt, unless you keep that folder
  on a volume.
- If you also open the same project outside the container, the hooks in `.claude/settings.local.json` point to the
  extension of one side only. The other side rewrites them when it opens the folder. Run Enable again if Check Setup
  says `The hooks belong to another version or another editor.`

## Enable does not work

- `... is a link that leads outside this project, so Claude Reviewer does not write there.` `.claude`, or the settings file
  in it, is a symbolic link to another place. Enable would change the file there, which other projects may use too.
  Replace the link with a real folder or file, then run Enable again.
- `settings.local.json is not valid JSON: ...` Fix `.claude/settings.local.json`. Comments and trailing commas are
  not allowed. Then run Enable again.
- `Close any editor showing .claude/settings.local.json and run Enable again` Close that tab, then run Enable again.
- `settings.local.json changed while previewing; run Enable again` Another program wrote the file. Run Enable again.

## Restore leaves a file alone

A restore names the files it did not change. Save or revert a file with unsaved changes, wait until Claude finishes,
then restore again. See [History](reference.md#history).

## Commit message or Edit with Claude: CLI not found

`Claude Code CLI not found. Install the Claude Code extension or set claudeReview.commitMessage.claudePath.`

Do one of the two. The setting is used by commit messages, Edit with Claude, Fix with Claude and History summaries.

## Still stuck

[Open an issue](https://github.com/JEANSZJEANSZ/Claude-reviewer/issues/new/choose) and paste the Check Setup report.
The report has folder names and the name of your account on this machine, but no paths. Read it before you post it, and remove names you do not want to share.

`hook.log` in the storage folder has more detail, but it contains full paths of your project. Remove them before you
post any of it.
