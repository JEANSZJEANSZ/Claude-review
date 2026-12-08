import * as path from 'node:path';
import * as vscode from 'vscode';
import { StaleHunkError } from '../core/apply';
import { plural } from '../shared/plural';
import { BaselineUnavailableError, BatchError, ReviewLockedError } from '../store/store';
import { baselineUri } from './baselineProvider';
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
  } else msg = `Claude Review: ${text(e)}`;
  const stale = e instanceof StaleHunkError || (e instanceof AggregateError && e.errors.some((x) => x instanceof StaleHunkError));
  if (stale) void set.refreshAll();
  void vscode.window.showErrorMessage(msg);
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
  const active = vscode.window.activeTextEditor?.document.uri;
  return active && set.find(active);
}

export function registerCommands(ctx: vscode.ExtensionContext, set: StoreSet, out: vscode.OutputChannel): void {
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

  /** Run one batch op per store; merge failures into one BatchError. */
  const forAllStores = async (op: (ref: PendingRef) => Promise<void>): Promise<void> => {
    const seen = new Set<unknown>();
    const errors: unknown[] = [];
    const relPaths: string[] = [];
    for (const ref of set.pending()) {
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

  ctx.subscriptions.push(
    vscode.commands.registerCommand(
      'claudeReview.acceptAll',
      guard(() => forAllStores((ref) => ref.store.acceptAll())),
    ),
    vscode.commands.registerCommand(
      'claudeReview.rejectAll',
      guard(async () => {
        const n = set.pending().length;
        if (n === 0) return;
        const ok = await vscode.window.showWarningMessage(
          `Reject all changes in ${plural(n, 'file')}? Added files will be deleted.`,
          { modal: true },
          'Reject All',
        );
        if (ok !== 'Reject All') return;
        await forAllStores((ref) => ref.store.rejectAll());
      }),
    ),
    vscode.commands.registerCommand(
      'claudeReview.acceptFile',
      guard(async (arg) => {
        const ref = target(arg);
        if (ref) await ref.store.acceptFile(ref.file.relPath);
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
        await ref.store.rejectFile(ref.file.relPath);
      }),
    ),
    // M3 version; Task 12 replaces this with the per-hunk view.
    vscode.commands.registerCommand(
      'claudeReview.openFile',
      guard(async (arg) => {
        const ref = target(arg);
        if (!ref) return;
        const left = baselineUri(ref.folder, ref.file.relPath);
        const name = path.posix.basename(ref.file.relPath);
        if (ref.file.status === 'deleted') {
          await vscode.commands.executeCommand('vscode.open', left);
          return;
        }
        await vscode.commands.executeCommand('vscode.diff', left, vscode.Uri.file(ref.file.absPath), `${name} (Claude changes)`);
      }),
    ),
    vscode.commands.registerCommand(
      'claudeReview.reveal',
      guard(async () => {
        await vscode.commands.executeCommand('claudeReview.files.focus');
      }),
    ),
  );
}
