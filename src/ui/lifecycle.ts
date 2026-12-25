import * as vscode from 'vscode';
import { withSnapshotLock } from '../hook/shadow';
import { updateState } from '../hook/state';
import { endAllTurns } from '../hook/turns';
import { storageDirFor } from '../shared/paths';
import type { ReviewStatusBar } from './statusBar';
import type { StoreSet } from './stores';

/** `running` this long without any baseline or state change means Claude crashed before its Stop hook. */
export const STALE_MS = 30 * 60_000;
const CHECK_INTERVAL_MS = 30_000;

/**
 * Turn lifecycle: keeps the `claudeReview.hasPending` / `claudeReview.running` context keys in sync and
 * guards against a stale `running` flag (no Stop hook ran) by offering an Unlock.
 */
export class Lifecycle implements vscode.Disposable {
  private readonly subs: vscode.Disposable[] = [];
  private readonly timer: NodeJS.Timeout;
  private signature = '';
  private lastActivity: number;
  private stale = false;
  private last = { hasPending: false, running: false };

  constructor(
    private readonly set: StoreSet,
    private readonly statusBar: ReviewStatusBar,
    private now: () => number = Date.now,
  ) {
    this.lastActivity = now();
    this.subs.push(
      set.onDidChange(() => this.onChange()),
      vscode.commands.registerCommand('claudeReview.unlock', () => this.unlock()),
    );
    this.timer = setInterval(() => this.check(), CHECK_INTERVAL_MS);
    this.onChange();
  }

  /** Test hook: swap the clock. */
  setNow(now: () => number): void {
    this.now = now;
    this.lastActivity = now();
  }

  contextValues(): { hasPending: boolean; running: boolean } {
    return { ...this.last };
  }

  /** Re-evaluate the stale rule against the clock. */
  check(): void {
    if (this.now() < this.lastActivity) this.lastActivity = this.now(); // the clock was set back
    const stale = this.set.running && this.now() - this.lastActivity > STALE_MS;
    if (stale === this.stale) return;
    this.stale = stale;
    void vscode.commands.executeCommand('setContext', 'claudeReview.stale', stale);
    this.statusBar.setStale(stale);
  }

  dispose(): void {
    clearInterval(this.timer);
    for (const s of this.subs) s.dispose();
  }

  private onChange(): void {
    this.last = { hasPending: this.set.pending().length > 0, running: this.set.running };
    void vscode.commands.executeCommand('setContext', 'claudeReview.hasPending', this.last.hasPending);
    void vscode.commands.executeCommand('setContext', 'claudeReview.running', this.last.running);
    // Any change to the running flag or the set of pending changes counts as activity.
    const signature = JSON.stringify([
      this.last.running,
      [...this.set.stores.values()].map((st) => st.stateUpdatedAt),
      this.set.pending().map((p) => [p.folder.uri.toString(), p.file.relPath, p.file.status, p.file.hunks.length]),
    ]);
    if (signature !== this.signature) {
      this.signature = signature;
      this.lastActivity = this.now();
    }
    this.check();
  }

  private async unlock(): Promise<void> {
    const refused = () => void vscode.window.showInformationMessage('Claude Reviewer: still locked, because Claude is active.');
    this.check();
    if (!this.stale) {
      if (this.set.running) refused();
      return;
    }
    const ok = await vscode.window.showWarningMessage(
      'Claude has been running for over 30 minutes without activity; it may have crashed. Unlock the review?',
      { modal: true },
      'Unlock',
    );
    // Activity or a new turn may have happened while the modal was open.
    this.check();
    if (ok !== 'Unlock') return;
    if (!this.stale) {
      if (this.set.running) refused();
      return;
    }
    let active = false;
    try {
      for (const folder of this.set.folders()) {
        if (!this.set.storeFor(folder)?.running) continue;
        const dir = storageDirFor(folder.uri.fsPath, process.env);
        const unlock = async () => {
          await updateState(dir, (st) => {
            // A hook that wrote while we waited for the lock means Claude is alive. No readable time, or one in the
            // future (the clock was set back), says nothing: unlock.
            const age = this.now() - Date.parse(st.updatedAt);
            if (!(age >= 0 && age <= STALE_MS)) return endAllTurns(st);
            active = true;
            return false;
          });
          return true;
        };
        if ((await withSnapshotLock(dir, unlock)) === undefined) await unlock(); // the user asked: a stuck lock does not stop it
      }
    } catch (e) {
      void vscode.window.showErrorMessage(`Claude Reviewer: could not unlock: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (active) refused();
  }
}
