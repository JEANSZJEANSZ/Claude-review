# Privacy

Claude Reviewer has no account, no server of its own for your code, and no usage statistics. It keeps copies of your
files on the machine where it runs, and it sends code to Claude only for the features listed below.

## Where the data is

| System | Folder |
|---|---|
| Windows | `C:\Users\<you>\.claude-review\` |
| Linux | `/home/<you>/.claude-review/` |
| macOS | `/Users/<you>/.claude-review/` |

If the environment variable `CLAUDE_REVIEW_HOME` is set, that folder is used instead. With Remote - SSH the data is
on the server. In a container it is in the container.

[Storage format](storage-format.md) describes every file.

## What is stored

- **Copies of files that Claude changed**, as they were before. One copy per file that waits for review, and more in
  the History (by default the last 20 prompts per folder, at most 200 MB).
- **Snapshots of your project** for shell tracking, taken before Claude's shell commands: a private git repository
  that holds the content of your project files, also of files that Claude did not change. It keeps them after you keep
  or undo a change. Files that your `.gitignore` excludes are left out, **except small
  ones (1 MB or less), for example `.env`**. So copies of your secrets can be in this folder. Ignored folders such as
  `node_modules` are not entered. Turn `claudeReview.trackBash` off to stop new snapshots. Old ones stay until you
  delete them.
- **The first 500 characters of each prompt**, for the History.
- **Paths and times**: your project folders, file names, session ids, and a log (`hook.log`).

The copies are not encrypted. On Linux and macOS only your account (and an administrator) can open the folder. On Windows
the rights of your user folder apply.

Outside this folder:

- Enable adds hooks to `.claude/settings.local.json` in your project.
- VS Code keeps a few notes for the extension, such as which folders you enabled or told it not to ask about.
- While a review diff tab is open, two `diffEditor` settings of VS Code are changed
  ([details](reference.md#inline-diff-editor-settings)).

## What is sent to Claude, and when

These features use the Claude Code CLI and your own Claude Code login. Without them, Claude Reviewer sends nothing to
Claude.

| Feature | When | What is sent |
|---|---|---|
| Commit message | You click the button | The diff of your changes, the names of changed files and the last 20 commit subjects. Lock files, minified files, binary files and files that look like secrets by their name are sent by name only. [Details](reference.md#privacy) |
| Edit with Claude | You send the box | The selected code, up to 60 lines before and after it, the file path, the language and your instruction. **This is true for every file, also `.env`.** |
| Fix with Claude | You choose it on an error | The same, with the lines around the error and the text of the error. |
| History summaries | Only if you turn on `claudeReview.history.aiSummary`: after a prompt ends | The diff of that prompt. Files that look like secrets by their name are left out. |

Secrets inside other files are not detected. What Claude does with the data is covered by your agreement with
Anthropic. Claude Code itself reads and sends your files on its own; Claude Reviewer does not change that.

## Other network use

To check for updates, the extension reads a small file from `claude-review.pages.dev`: shortly after start, every 30
minutes, and when you come back to the window. When you update, it downloads the new package. No data about you or
your code is added to the request. The server sees your IP address, as every web server does. Set
`claudeReview.update.mode` to `off` to stop the automatic checks. **Claude Reviewer: Check for Updates** still works.
A copy installed from an extension store never contacts this site; the store updates it.

## Delete everything

1. In each project, run **Claude Reviewer: Disable for this Workspace**. It removes the hooks and asks what to do with
   the stored data. **Claude Reviewer: Remove Hooks From All Folders** removes the hooks everywhere at once, and keeps
   the data.
2. Close the review tabs, then uninstall the extension.
3. Delete the `.claude-review` folder (see the table above), or the folder in `CLAUDE_REVIEW_HOME`.

Do step 3 last: while the hooks are installed, the next Claude session creates the folder again. To delete the data of
one project only, use **Claude Reviewer: Clean Up Storage**.
