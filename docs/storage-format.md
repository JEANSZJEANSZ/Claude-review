# Storage format

Everything Claude Review stores is below one folder, the **storage root**: `~/.claude-review/`, or the folder in the
environment variable `CLAUDE_REVIEW_HOME`. All files are UTF-8. Times are milliseconds since 1970 unless noted.

Writers: **hook** is `hook.js`, run by Claude Code. **Extension** is the VS Code extension. **Uninstall** is the
script that runs when the extension is removed.

- [Files in the root](#files-in-the-root)
- [Which folder is mine](#which-folder-is-mine)
- [Files of one project](#files-of-one-project)
- [Copies: `baselines/`](#copies-baselines)
- [`state.json`](#statejson)
- [History](#history)
- [Shell tracking](#shell-tracking)
- [Older and newer versions](#older-and-newer-versions)

## Files in the root

| Path | Content | Written by |
|---|---|---|
| `<project id>/` | The data of one project folder (below). | hook, extension |
| `enabled-projects.json` | Array of project folders that Enable turned on. A file that cannot be read is renamed to `enabled-projects.json.bad`. | extension, at Enable |
| `created-settings.json` | `{ "<settings file path>": { "dir": bool } }`: settings files that Enable created; `dir`: it also created `.claude/`. | extension, at Enable and Disable; uninstall |
| `fs-probe.json` | `"v2:<device>": bool`: whether file creation times are reliable there. `denied`: `{ "<folder>": time }`, folders where the test was not possible. | hook, at the first shell call on a device |
| `links/<project id>` | Linux and macOS: the name of the folder that holds the data of this project, when an older version saved it under the path of a symbolic link. | hook, extension |
| `commit-msg/`, `inline-edit/` | Empty folders in which the Claude Code CLI is started, outside every project. | extension |
| `<project id>.deleting-<hex>/`, `.deleted-<hex>/` | A project folder that is being deleted. Removed, or put back, by the daily cleanup. | extension |

On Linux and macOS only you can open this folder and the project folders in it (mode `0700`).

`*.tmp` files are a write in progress. A leftover one can be deleted. Check Setup writes and removes
`.check-<pid>.tmp`.

## Which folder is mine

The project id is the first 16 characters of the SHA-1 of the project folder's full path, with forward slashes and no
slash at the end; on Windows in lower case. On Linux and macOS symbolic links in the path are resolved first (0.8.0 and
older did not do this; such a folder stays in use, see `links/`). The easiest way to find a folder: open `project.json` in each, or run
**Claude Review: Clean Up Storage**, which lists them by project.

## Files of one project

| File | Content | Written by |
|---|---|---|
| `project.json` | `{ projectDir }` | hook, with the first copy |
| `root.json` | `{ projectDir, owners: { "<process id>": { siblings: [folders open in that window] } } }`. Removed when no window has the folder open. | extension |
| `config.json` | `{ trackBash, snapshotBudgetSeconds, historyMaxTurns, historyMaxMB }`: the settings the hook needs. | extension, at start and when a setting changes |
| `state.json` | See [below](#statejson). | hook; extension (Unlock) |
| `baselines/<file id>.json` | The copy of a file that waits for review. | hook; extension (Keep, Undo, Edit with Claude) |
| `changed-by/<file id>.jsonl` | One line per other session and turn that changed the same file: `{ id, turn, at, home, copy }`: session id, start of its turn, time of the note, storage folder of that session, and `capturedAt` of the copy it belongs to. Deleted with the copy. | hook |
| `history/` | See [History](#history). | hook, extension |
| `last-used.json` | `{ at }`: last prompt or tool call, at most once an hour. Used by the automatic cleanup. | hook |
| `user-saves.json` | Array of `{ relPath, at }`: files you saved in the editor while Claude worked. The newest 5,000. | extension; hook clears it at a new prompt when no other chat is working |
| `notices.json` | Array of `{ at, kind, folder, message }`: shell changes that may be missing. The newest 50. | hook |
| `hook.log` | Text lines: time (ISO), event, message. | hook |
| `snapshot.lock` | Lock: `<process id>-<random>`. Also `snapshot.lock.waiting` and `snapshot.lock.steal`. | hook, extension |

`<file id>` is the SHA-1 (40 characters) of the file's path in the project, with forward slashes; on Windows of the
lower-case path.

## Copies: `baselines/`

```json
{ "version": 1, "relPath": "src/app.js", "existed": true, "isBinary": false, "encoding": "utf8",
  "content": "...", "capturedAt": "2026-01-01T10:00:00.000Z" }
```

| Field | Meaning |
|---|---|
| `version` | `1` |
| `relPath` | Path in the project, forward slashes. |
| `existed` | `false`: the file did not exist. Undo deletes it. |
| `isBinary`, `encoding` | `utf8` for text; `base64` for binary. |
| `content` | The file before the change. |
| `capturedAt` | ISO time of the copy. |
| `sessionId` | Optional. Claude session that made the change; `inline-edit` for Edit with Claude. |
| `contentAt` | Optional. Time of the state `content` shows. For a shell call: the start of the call. |
| `mode` | Optional. File permissions; Linux and macOS only. |

The first copy of a file wins: the hook never overwrites one. Keep deletes it. A copy that is equal to the file on
disk is deleted by the extension when Claude is not working and no edit for it can still be coming.

## `state.json`

Has no `version` field. Written by the hook, and by the extension on Unlock.

| Field | Meaning |
|---|---|
| `running` | The review is locked. |
| `updatedAt` | ISO time of the last write. |
| `turns` | By session id, the latest turn of each session: `startedAt`, `seenAt` (last sign of life), `open`; optional `unfinishedSince`, `unreported` (closed by something else than its own hook), `linked` (other storage folders it changed), `prompt` (500 characters), `historyAt` (set if the clock went back). |
| `turnStartedAt` | Start of the current turn. |
| `unfinishedSince` | Start of the oldest turn since the last normal end. Changes captured after it are not kept automatically. |
| `calls` | Open shell calls by tool use id: `tree`, `nested` (repo path to tree), `repos`, `scan { truncated, at }`, `startedAt`, `background`, `sessionId`. |
| `linked` | Other storage folders that are locked for this turn. |
| `lockedBy` | Set in a folder that another session's folder locked: that storage folder. |
| `prevTurn` | `{ linked, startedAt, endedAt, starts? }`: other folders the last finished turn changed. |
| `carry` | `{ linked, startedAt }`: the same for a turn that did not end normally. |
| `snapshot`, `nestedSnapshots`, `nestedRepos`, `nestedScan` | Only from older versions (one snapshot per turn). Still read. |

## History

One folder per prompt that changed files, and per restore: `history/<startedAt, 13 digits>-<8 hex of the session>/`,
or `...-restore0/` for a restore.

| File | Content | Written by |
|---|---|---|
| `turn.json` | `{ version: 1, turnId, kind: "turn" \| "restore", sessionId?, startedAt, endedAt?, how?: "finished" \| "interrupted", prompt, incomplete?, files?, bytes? }`. `files`: by path, `{ before, after? }`, SHA-256 of the file before and after (`null`: no file; `redo: true`: changed again after an end). `incomplete`: some changes may be missing. | hook; extension (restore) |
| `files/<file id>.json` | The file before this turn or restore, same format as a copy. An empty file means: it could not be saved. | hook; extension (restore) |
| `pending/<file id>.json` | Restore only: review copies that the restore took out, to put back on undo. | extension |
| `summary.json` | `{ version: 1, text }`: the AI summary. | extension |
| `summary.claim` | Process id of the window that makes the summary. | extension |
| `snapshot.lock` | Lock while `turn.json` changes. | hook |

Folders named `history/.del-*` are being deleted. The oldest entries are deleted at a new prompt, when
`claudeReview.history.maxTurns` or `maxMB` is passed.

## Shell tracking

| File | Content |
|---|---|
| `shadow.git/` | A git repository with snapshots of the project folder. `info/exclude` keeps nested repositories out; `info/attributes` stops git from changing line endings or content. `warm.json` `{ pid?, startedAt }`: git is still indexing in the background. |
| `shadow-nested/<sha1 of the path>.git/` | The same for each git repository inside the folder. |
| `shadow-gaps.json` | `{ trees: { "<repo>/<tree>": id }, sets: { id: { left, unread, capped } } }`: files a snapshot does not hold, so that they are never taken for new files. |
| `shadow-skip.json` | `{ reason: "git-missing" \| "too-many-files", until }`: no snapshots until then (1 hour). |
| `shadow-gc.stamp` | Time of the last `git gc`, at most once a day. |

All written by the hook. **Claude Review: Clean Up Storage**, **Compact**, runs `git gc` on these repositories.

## Older and newer versions

The extension and the hooks can differ in version when two editors use the same project.

| Data | What a version does when it does not know it |
|---|---|
| Copy with another `version` | Higher: not shown in the review, never changed or deleted, and a message asks you to update. Any other: not shown and not deleted by Keep All or a new prompt; the extension logs `skipping unreadable baseline`. It still counts as a pending change for the automatic cleanup, so the folder is kept. |
| `turn.json` with another `version` | Higher: not listed, changed or deleted, and Restore is refused for this folder. Any other: listed as an incomplete entry if it has copies, and history limits can delete it. |
| History copy with another `version` | Restore leaves that file alone. |
| `summary.json` with another `version` | No summary is shown. |
| Unknown field in `state.json` | Ignored, and dropped at the next write. A `state.json` without a boolean `running` counts as not running. |
| Unknown field in a copy or in `turn.json` | Ignored. |

Data of older versions stays readable:

- Copies without `sessionId` (0.5.0 and older) are not kept by a new prompt. They wait for your Keep or Undo.
- Copies without `contentAt` use `capturedAt`.
- The one-snapshot-per-turn fields of `state.json` are still read.
- `fs-probe.json` entries without `v2:` are kept and not used.

A project folder that holds a copy or a `turn.json` with a higher `version` is not deleted (Disable, Clean Up, automatic
cleanup). Update Claude Review first.
