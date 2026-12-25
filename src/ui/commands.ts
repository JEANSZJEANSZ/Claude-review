import * as vscode from 'vscode';
import { StaleHunkError } from '../core/apply';
import { plural } from '../shared/plural';
import { reviewable } from '../shared/reviewable';
import { BaselineUnavailableError, BatchError, ReviewLockedError } from '../store/store';
import { rejectAllMessage, rejectBinariesMessage } from './confirmText';
import { neighbour } from './fileNav';
import type { HunkView } from './hunkView';
import { noLinks } from './noLinks';
import type { PendingRef, StoreSet } from './stores';
import { parseElement } from './tree';

export const MSG_LOCKED = 'Claude is still working — wait until it finishes.';
export const MSG_STALE = 'The file changed since this view was computed. Review refreshed; try again.';
export const MSG_NOT_READY = 'Saved original not ready yet; try again in a moment.';

/** Turn any command failure into a short error message. Never throws. */
function report(e: unknown, set: StoreSet, out: vscode.OutputChannel): void {
  const text = (err: unknown) => (err instanceof Error ? err.message : String(err));
  out.appendLine(`error: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
  let msg: string;
  if (e instanceof ReviewLockedError) msg = MSG_LOCKED;
  else if (e instanceof StaleHunkError) msg = MSG_STALE;
  else if (e instanceof BaselineUnavailableError) msg = MSG_NOT_READY;
  else if (e instanceof AggregateError) {
    const rel = e instanceof BatchError ? e.relPaths[0] : undefined;
    const first = e.errors[0];
    msg = `${plural(e.errors.length, 'file')} could not be updated: ${rel ? `${rel}: ` : ''}${text(first)}`;
  } else msg = `Claude Reviewer: ${text(e)}`;
  const stale = e instanceof StaleHunkError || (e instanceof AggregateError && e.errors.some((x) => x instanceof StaleHunkError));
  if (stale) void set.refreshAll();
  void vscode.window.showErrorMessage(noLinks(msg));
}

/** Resolve a command argument (tree element, file Uri, relPath, or none = active editor). */
function resolveTarget(set: StoreSet, arg: unknown): PendingRef | undefined {
  if (arg instanceof vscode.Uri) return set.find(arg);
  if (typeof arg === 'string') {
    const el = parseElement(arg);
    if (el?.kind === 'file') {
      const folder = set.folders().find((f) => f.uri.toString() === el.folderKey);
      return folder && set.find(vscode.Uri.joinPath(folder.uri, ...el.relPath.split('/')));
    }
    if (el) return undefined;
    return set.pending().find((p) => p.file.relPath === arg);
  }
  if (typeof arg === 'object' && arg !== null && 'relPath' in arg && 'folderKey' in arg) {
    const { relPath, folderKey } = arg as { relPath: string; folderKey: string };
    return set.pending().find((p) => p.folder.uri.toString() === folderKey && p.file.relPath === relPath);
  }
  const active = vscode.window.activeTextEditor?.document.uri;
  return active && set.find(active);
}

export function registerCommands(ctx: vscode.ExtensionContext, set: StoreSet, out: vscode.OutputChannel,
  view: HunkView,
  overview: { show(): void },
): void {
  const guard =
    (fn: (...args: unknown[]) => Promise<void>) =>
    async (...args: unknown[]): Promise<void> => {
      try {
        await fn(...args);
      } catch (e) {
        report(e, set, out);
      }
    };

  const target = (arg: unknown): PendingRef | undefined => {
    const ref = resolveTarget(set, arg);
    if (!ref) void vscode.window.showInformationMessage('No pending Claude change for this file.');
    return ref;
  };

  /** Run a resolve op; when it came from the review editor, overview or tree, move on to the next change. */
  const resolving = async (ref: PendingRef, hunkId: string | undefined, fromUi: boolean, op: () => Promise<void>): Promise<void> => {
    if (!fromUi) return op();
    const tok = view.beginAdvance(ref, hunkId);
    let ok = false;
    try {
      await op();
      ok = true;
    } finally {
      await view.finishAdvance(tok, ok, () => overview.show());
    }
  };

  /** True when the command comes from the review editor of `ref` (not from typing in another editor). */
  const inReviewEditor = (ref: PendingRef): boolean => {
    const active = view.activeRef();
    // focusedOn: a click on the review page (a webview) must not count, even if Cursor still reports the file's
    // editor as activeTextEditor.
    return !!active && active.store === ref.store && active.file.relPath === ref.file.relPath && view.focusedOn(ref);
  };

  /**
   * Whether a file-level Accept/Reject should jump to the next change in the editor: from a tree row, or while the
   * file's own review editor is active. Not from the review page or the chat view (`{relPath, folderKey}`) with no
   * editor of that file open: the page moves its own highlight, and opening an editor there is unexpected.
   */
  const fromUiArg = (arg: unknown, ref: PendingRef): boolean => {
    if (typeof arg === 'string') return parseElement(arg) !== undefined; // a bare relPath is a programmatic call
    return inReviewEditor(ref);
  };

  /** Accept/reject one hunk: given as (relPath, hunkId, folderKey) or the hunk at the cursor. */
  const hunkOp = async (verb: 'accept' | 'reject', args: unknown[]): Promise<void> => {
    const [relPath, hunkId, folderKey] = args;
    let ref: PendingRef | undefined;
    let hunkIdToUse: string | undefined;
    if (typeof relPath === 'string' && typeof hunkId === 'string') {
      ref = set.pending().find((p) => p.file.relPath === relPath && (!folderKey || p.folder.uri.toString() === folderKey));
      hunkIdToUse = hunkId;
    } else {
      ref = view.activeRef();
      hunkIdToUse = ref && view.hunkAtCursor(ref)?.id;
    }
    if (!ref || !hunkIdToUse) {
      void vscode.window.showInformationMessage('No pending Claude hunk here.');
      return;
    }
    if (ref.store.running) {
      void vscode.window.showWarningMessage(MSG_LOCKED);
      return;
    }
    const id = hunkIdToUse;
    const store = ref.store;
    const rel = ref.file.relPath;
    await resolving(ref, id, inReviewEditor(ref), () => (verb === 'accept' ? store.acceptHunk(rel, id) : store.rejectHunk(rel, id)));
  };

  const step = async (dir: 1 | -1): Promise<void> => {
    if (!(await view.step(dir))) void vscode.window.showInformationMessage('No pending Claude hunks.');
  };

  /** Show the first change of the next or previous pending file. */
  const stepFile = async (dir: 1 | -1): Promise<void> => {
    // The tab first: an image preview has no text editor, and the next step must start from it, not from the top.
    const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
    const uri =
      input instanceof vscode.TabInputTextDiff
        ? input.modified
        : input instanceof vscode.TabInputText || input instanceof vscode.TabInputCustom
          ? input.uri
          : vscode.window.activeTextEditor?.document.uri;
    const here = uri && set.find(uri);
    const next = neighbour(set.shown().filter(reviewable), (p) => p.store === here?.store && p.file.relPath === here.file.relPath, dir);
    if (!next) {
      void vscode.window.showInformationMessage('No pending Claude changes.');
      return;
    }
    // A deleted or binary file has no editor to move the cursor in.
    const noCursor = next.file.status === 'deleted' || next.file.isBinary;
    await view.show(next, { line: noCursor ? undefined : next.file.hunks[0]?.curStart });
  };

  /** Run one batch op per store; merge failures into one BatchError. */
  const forAllStores = async (op: (ref: PendingRef) => Promise<void>, only?: (ref: PendingRef) => boolean): Promise<void> => {
    const seen = new Set<unknown>();
    const errors: unknown[] = [];
    const relPaths: string[] = [];
    for (const ref of set.pending()) {
      if (only && !only(ref)) continue;
      if (seen.has(ref.store)) continue;
      seen.add(ref.store);
      try {
        await op(ref);
      } catch (e) {
        if (e instanceof BatchError) {
          errors.push(...e.errors);
          relPaths.push(...e.relPaths);
        } else {
          errors.push(e);
          relPaths.push('');
        }
      }
    }
    if (errors.length === 1 && relPaths[0] === '') throw errors[0];
    if (errors.length > 0) throw new BatchError(errors, relPaths, `${plural(errors.length, 'file')} failed`);
  };

  /** The folder a Binary files button belongs to (`{folderKey}`); every folder when there is none. */
  const binaryScope = (arg: unknown): ((ref: PendingRef) => boolean) | undefined => {
    const folderKey = (arg as { folderKey?: unknown } | undefined)?.folderKey;
    return typeof folderKey === 'string' ? (ref) => ref.folder.uri.toString() === folderKey : undefined;
  };

  ctx.subscriptions.push(
    vscode.commands.registerCommand(
      'claudeReview.acceptAll',
      guard(() => forAllStores((ref) => ref.store.acceptAll())),
    ),
    vscode.commands.registerCommand('claudeReview.keepAll', () => vscode.commands.executeCommand('claudeReview.acceptAll')),
    vscode.commands.registerCommand('claudeReview.undoAll', () => vscode.commands.executeCommand('claudeReview.rejectAll')),
    vscode.commands.registerCommand(
      'claudeReview.rejectAll',
      guard(async () => {
        const n = set.pending().length;
        if (n === 0) return;
        const ok = await vscode.window.showWarningMessage(
          rejectAllMessage(n, set.hiddenBinaryCount()),
          { modal: true },
          'Reject All',
        );
        if (ok !== 'Reject All') return;
        await forAllStores((ref) => ref.store.rejectAll());
      }),
    ),
    vscode.commands.registerCommand(
      'claudeReview.acceptBinaries',
      guard((arg) => forAllStores((ref) => ref.store.acceptBinaries(), binaryScope(arg))),
    ),
    vscode.commands.registerCommand(
      'claudeReview.rejectBinaries',
      guard(async (arg) => {
        const n = set.pending().filter((p) => p.file.kind === 'binary' && (binaryScope(arg) ?? (() => true))(p)).length;
        if (n === 0) return;
        const ok = await vscode.window.showWarningMessage(rejectBinariesMessage(n), { modal: true }, 'Reject All');
        if (ok !== 'Reject All') return;
        await forAllStores((ref) => ref.store.rejectBinaries(), binaryScope(arg));
      }),
    ),
    vscode.commands.registerCommand(
      'claudeReview.acceptFile',
      guard(async (arg) => {
        const ref = target(arg);
        if (ref) await resolving(ref, undefined, fromUiArg(arg, ref), () => ref.store.acceptFile(ref.file.relPath));
      }),
    ),
    vscode.commands.registerCommand(
      'claudeReview.rejectFile',
      guard(async (arg) => {
        const ref = target(arg);
        if (!ref) return;
        if (ref.file.status === 'added') {
          const ok = await vscode.window.showWarningMessage(
            `Reject ${ref.file.relPath}? Claude created this file; it will be deleted.`,
            { modal: true },
            'Delete File',
          );
          if (ok !== 'Delete File') return;
        }
        await resolving(ref, undefined, fromUiArg(arg, ref), () => ref.store.rejectFile(ref.file.relPath));
      }),
    ),
    vscode.commands.registerCommand(
      'claudeReview.openFile',
      guard(async (arg) => {
        const ref = target(arg);
        const viewColumn = (arg as { viewColumn?: vscode.ViewColumn } | undefined)?.viewColumn;
        if (ref) await view.show(ref, { viewColumn });
      }),
    ),
    vscode.commands.registerCommand('claudeReview.acceptHunk', guard((...a) => hunkOp('accept', a))),
    vscode.commands.registerCommand('claudeReview.rejectHunk', guard((...a) => hunkOp('reject', a))),
    vscode.commands.registerCommand('claudeReview.nextHunk', guard(() => step(1))),
    vscode.commands.registerCommand('claudeReview.prevHunk', guard(() => step(-1))),
    vscode.commands.registerCommand('claudeReview.nextFile', guard(() => stepFile(1))),
    vscode.commands.registerCommand('claudeReview.prevFile', guard(() => stepFile(-1))),
    vscode.commands.registerCommand('claudeReview.openOverview', () => overview.show()),
    vscode.commands.registerCommand(
      'claudeReview.reveal',
      guard(async () => {
        await vscode.commands.executeCommand('claudeReview.files.focus');
      }),
    ),
  );
}
