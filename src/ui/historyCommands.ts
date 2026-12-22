import { promises as fsp } from 'node:fs';
import * as vscode from 'vscode';
import { decodeTextBuffer } from '../core/text';
import { storageDirFor } from '../shared/paths';
import { readAfter, readCopy, type HistoryEntry } from '../store/history';
import type { RestorePlan, RestoreResult } from '../store/restore';
import { ReviewLockedError, type ReviewStore } from '../store/store';
import { copyText, historyUri } from './checkpointProvider';
import { MSG_LOCKED } from './commands';
import type { HistoryFeed, HistoryRef } from './historyFeed';
import {
  listNames,
  nothingText,
  pickItem,
  promptLabel,
  restoreQuestion,
  restoreReport,
  SKIP_EDITED,
  UNDO_RESTORE,
  type FolderFailure,
} from './historyText';
import type { StoreSet } from './stores';

const MSG_GONE = 'That prompt is no longer in the history.';

/** One folder's part of a prompt or restore. */
interface Target {
  folder: vscode.WorkspaceFolder;
  store: ReviewStore;
  turnId: string;
}

interface Found {
  folder: vscode.WorkspaceFolder;
  entry: HistoryEntry;
}

const errText = (e: unknown): string => (e instanceof ReviewLockedError ? MSG_LOCKED : e instanceof Error ? e.message : String(e));

/** A HistoryRef, or the id of a history row in the tree; undefined for anything else. */
function parseRef(arg: unknown): HistoryRef | undefined {
  if (typeof arg === 'string') {
    const [kind, folderKey, turnId] = arg.split('\u0001');
    return kind === 'H' && folderKey && turnId ? { folderKey, turnId } : undefined;
  }
  const ref = arg as Partial<HistoryRef> | null | undefined;
  return typeof ref?.folderKey === 'string' && typeof ref.turnId === 'string' ? { folderKey: ref.folderKey, turnId: ref.turnId } : undefined;
}

/** `claudeReview.restoreCheckpoint` and `claudeReview.showCheckpoint`. Both take a HistoryRef; without one they ask which prompt. */
export function registerHistoryCommands(ctx: vscode.ExtensionContext, stores: StoreSet, feed: HistoryFeed, out: vscode.OutputChannel): void {
  const log = (e: unknown) => out.appendLine(`history: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
  const guard =
    <A extends unknown[]>(fn: (...args: A) => Promise<void>) =>
    async (...args: A): Promise<void> => {
      try {
        await fn(...args);
      } catch (e) {
        log(e);
        void vscode.window.showErrorMessage(`Claude Review: ${errText(e)}`);
      }
    };

  /** The same prompt in every open folder whose history has it. */
  const everywhere = (turnId: string): Found[] =>
    stores.folders().flatMap((folder) => {
      const entry = feed.entries(folder).find((e) => e.record.turnId === turnId);
      return entry ? [{ folder, entry }] : [];
    });

  /** The prompt the argument names, the named folder first. Without an argument: the one the user picks. */
  const choose = async (arg: unknown, placeHolder: string): Promise<{ found: Found[]; named: boolean } | undefined> => {
    const ref = parseRef(arg);
    if (ref) {
      // A turn that just ended may not be in every folder's list yet, and that folder would be left out silently.
      await feed.reload();
      const hit = feed.find(ref);
      if (!hit) {
        void vscode.window.showInformationMessage(MSG_GONE);
        return undefined;
      }
      const first = hit.folder;
      return { found: [hit, ...everywhere(ref.turnId).filter((f) => f.folder !== first)], named: true };
    }
    await feed.reload();
    const several = stores.folders().length > 1;
    const turnIds = [...new Set(stores.folders().flatMap((f) => feed.entries(f).map((e) => e.record.turnId)))].sort().reverse();
    if (turnIds.length === 0) {
      void vscode.window.showInformationMessage('There is no history yet.');
      return undefined;
    }
    const items = turnIds.map((turnId) => {
      const found = everywhere(turnId);
      const files = found.reduce((n, f) => n + f.entry.files.length, 0);
      return { ...pickItem(found[0].entry.record, files, several ? found.map((f) => f.folder.name) : []), found };
    });
    const picked = await vscode.window.showQuickPick(items, { placeHolder, matchOnDescription: true });
    return picked && { found: picked.found, named: false };
  };

  const targetsOf = (list: { folder: vscode.WorkspaceFolder; turnId: string }[]): Target[] =>
    list.flatMap(({ folder, turnId }) => {
      const store = stores.storeFor(folder);
      return store ? [{ folder, store, turnId }] : [];
    });

  /** Whether something was saved in this folder after the restore: undoing it then takes that back too. */
  const changedSince = (t: Target): boolean =>
    feed.entries(t.folder).some((e) => e.record.turnId !== t.turnId && e.record.startedAt >= Number(t.turnId.slice(0, 13)));

  /** How many prompts the restore takes back. One prompt can be in several folders, so it is counted once. */
  const counts = (record: HistoryEntry['record'], ready: { target: Target; plan: RestorePlan }[]) => {
    let turns = Math.max(...ready.map((r) => r.plan.turns));
    let otherChats = Math.max(...ready.map((r) => r.plan.otherChats));
    if (ready.length > 1 && record.kind === 'turn') {
      const later = new Map(
        ready
          .flatMap((r) => feed.entries(r.target.folder))
          .filter((e) => e.record.kind === 'turn' && e.record.startedAt >= record.startedAt)
          .map((e) => [e.record.turnId, e.record.sessionId]),
      );
      turns = Math.max(turns, later.size);
      otherChats = Math.max(otherChats, [...later.values()].filter((s) => s !== record.sessionId).length);
    }
    return { turns, otherChats };
  };

  /**
   * Restore the targets, after a question. `undo`: they are restore entries. `fromNote`: the user pressed Undo restore
   * right after a restore. Then the question is only asked when something happened to the files since, because the user
   * just chose to have them back.
   */
  const run = async (targets: Target[], record: HistoryEntry['record'], undo: boolean, fromNote: boolean): Promise<void> => {
    if (targets.some((t) => t.store.running)) {
      void vscode.window.showWarningMessage(MSG_LOCKED);
      return;
    }
    const label = record.prompt || record.kind === 'turn' ? promptLabel(record) : 'an earlier prompt';

    const ready: { target: Target; plan: RestorePlan }[] = [];
    const unplanned: FolderFailure[] = [];
    for (const target of targets) {
      try {
        ready.push({ target, plan: await target.store.previewRestore(target.turnId) });
      } catch (e) {
        log(e);
        unplanned.push({ name: target.folder.name, message: errText(e) });
      }
    }
    if (ready.length === 0) {
      void vscode.window.showErrorMessage(`Claude Review: cannot restore. ${unplanned.map((f) => f.message).join(' ')}`);
      return;
    }

    const plans = ready.map((r) => ({ name: r.target.folder.name, plan: r.plan }));
    const nothing = nothingText(label, plans, unplanned, undo);
    if (nothing) {
      void vscode.window.showInformationMessage(nothing);
      return;
    }

    const safe =
      fromNote &&
      unplanned.length === 0 &&
      ready.every((r) => !r.plan.incomplete && r.plan.blocked.length === 0 && r.plan.files.every((f) => !f.edited) && !changedSince(r.target));
    let skipEdited = false;
    if (!safe) {
      const q = restoreQuestion({ label, undo, plans, failed: unplanned, ...counts(record, ready) });
      const choice = await vscode.window.showWarningMessage(q.message, { modal: true, detail: q.detail }, ...q.buttons);
      if (!choice) return;
      skipEdited = choice === SKIP_EDITED;
    }

    const results: { target: Target; name: string; result: RestoreResult }[] = [];
    const failed: FolderFailure[] = [];
    const at = Date.now(); // one id in every folder: a row in History then undoes the restore in all of them
    for (const { target, plan } of ready) {
      if (plan.files.length === 0) continue;
      try {
        results.push({ target, name: target.folder.name, result: await target.store.restore(plan, { skipEdited, at }) });
      } catch (e) {
        log(e);
        failed.push({ name: target.folder.name, message: errText(e) });
      }
    }
    await feed.reload();

    const report = restoreReport(results, failed);
    const show = report.warn ? vscode.window.showWarningMessage : vscode.window.showInformationMessage;
    const back = results.flatMap((r) => (r.result.restoreTurnId ? [{ folder: r.target.folder, turnId: r.result.restoreTurnId }] : []));
    // Not awaited: the command is done, the notification may stay for a long time.
    void show(report.text, ...(report.undo ? [UNDO_RESTORE] : [])).then(
      guard(async (choice?: string) => {
        if (choice !== UNDO_RESTORE) return;
        await feed.reload();
        const again = targetsOf(back);
        if (again.length < back.length) {
          void vscode.window.showWarningMessage('A folder of that restore is no longer open. Open it and use "Undo restore" in History.');
          return;
        }
        await run(again, record, true, true);
      }),
    );
  };

  const restore = async (arg: unknown): Promise<void> => {
    const chosen = await choose(arg, 'Restore the files to before which prompt?');
    if (!chosen) return;
    const record = chosen.found[0].entry.record;
    const targets = targetsOf(chosen.found.map((f) => ({ folder: f.folder, turnId: record.turnId })));
    await run(targets, record, record.kind === 'restore', false);
  };

  /** The two sides of one file, or why it cannot be shown. */
  const sides = async (folder: vscode.WorkspaceFolder, turnId: string, relPath: string) => {
    const dir = storageDirFor(folder.uri.fsPath);
    const before = await readCopy(dir, turnId, relPath);
    if (!before) return 'its saved copy is missing or damaged';
    const after = await readAfter(dir, turnId, relPath);
    if (!after) return 'what it looked like afterwards is not known';
    if (before.existed && copyText(before) === undefined) return 'not a text file';

    const file = vscode.Uri.joinPath(folder.uri, ...relPath.split('/'));
    let right: vscode.Uri | undefined;
    if (after === 'current') {
      const bytes = await fsp.readFile(file.fsPath).catch((e: NodeJS.ErrnoException) => {
        if (e.code === 'ENOENT') return undefined;
        throw e;
      });
      if (bytes && !decodeTextBuffer(bytes)) return 'not a text file';
      right = bytes && file;
    } else if (after.existed) {
      if (copyText(after) === undefined) return 'not a text file';
      right = historyUri(folder, turnId, relPath, 'after');
    }
    const left = before.existed ? historyUri(folder, turnId, relPath, 'before') : undefined;
    if (!left && !right) return 'it was deleted since then';
    return { file, left, right };
  };

  const showChanges = async (arg: unknown): Promise<void> => {
    const chosen = await choose(arg, 'Show the changes of which prompt?');
    if (!chosen) return;
    // A row belongs to one folder; a line of the list stands for the prompt in all of them.
    const found = chosen.named ? chosen.found.slice(0, 1) : chosen.found;
    const record = found[0].entry.record;
    const title = `${record.kind === 'restore' ? 'Changes since the restore to before' : 'Changes of'} ${promptLabel(record)}`;

    const shown: { name: string; folder: vscode.WorkspaceFolder; file: vscode.Uri; relPath: string; left?: vscode.Uri; right?: vscode.Uri }[] = [];
    const hidden: string[] = [];
    let unreadable = 0;
    for (const { folder, entry } of found) {
      unreadable += entry.unreadable;
      for (const { relPath } of entry.files) {
        const name = found.length > 1 ? `${folder.name}/${relPath}` : relPath;
        const s = await sides(folder, record.turnId, relPath);
        if (typeof s === 'string') hidden.push(`${name} (${s})`);
        else shown.push({ name, folder, relPath, ...s });
      }
    }
    if (unreadable > 0) hidden.push(`${unreadable} with a damaged copy`);
    const note = hidden.length > 0 ? `Not shown: ${listNames(hidden)}.` : shown.length === 0 ? 'There are no changes to show for this prompt.' : undefined;
    if (note) void vscode.window.showInformationMessage(note);
    if (shown.length === 0) return;

    try {
      await vscode.commands.executeCommand(
        'vscode.changes',
        title,
        shown.map((s) => [s.file, s.left, s.right]),
      );
    } catch (e) {
      // Older editors have no view for several files.
      log(e);
      const picked = await vscode.window.showQuickPick(
        shown.map((s) => ({ label: s.name, s })),
        { placeHolder: 'Show the changes of which file?' },
      );
      if (!picked) return;
      const { s } = picked;
      const empty = historyUri(s.folder, record.turnId, s.relPath, 'empty');
      await vscode.commands.executeCommand('vscode.diff', s.left ?? empty, s.right ?? empty, `${s.name}: ${title}`);
    }
  };

  ctx.subscriptions.push(
    vscode.commands.registerCommand('claudeReview.restoreCheckpoint', guard(restore)),
    vscode.commands.registerCommand('claudeReview.showCheckpoint', guard(showChanges)),
  );
}
