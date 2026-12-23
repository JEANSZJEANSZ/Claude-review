import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { readNotices } from '../hook/notices';
import { normalizeProjectDir, storageDirFor } from '../shared/paths';
import type { Notice } from '../shared/types';
import { MUTED_KEY, nextTurn, noticesToShow, turnNotices, warningText } from './noticesModel';
import type { TurnTrack } from './noticesModel';
import type { ReviewStatusBar } from './statusBar';
import type { StoreSet } from './stores';
import { goneCheck } from './watchPlan';

const DEBOUNCE_MS = 300;

interface FolderState extends TurnTrack {
  shown: boolean;
  watcher?: fs.FSWatcher;
  timer?: NodeJS.Timeout;
}

/**
 * Watches each folder's notices.json and warns once per folder per turn (turn start = when its state turned to running).
 * Notices from before the extension started are history and are never shown.
 */
export class NoticeWatcher implements vscode.Disposable {
  private readonly folders = new Map<string, FolderState>();
  private readonly sub: vscode.Disposable;
  private readonly started = Date.now();

  constructor(
    private readonly set: StoreSet,
    private readonly statusBar: ReviewStatusBar,
    private readonly memento: vscode.Memento,
    private readonly out: vscode.OutputChannel,
  ) {
    this.sub = set.onDidChange(() => this.sync());
    this.sync();
  }

  dispose(): void {
    this.sub.dispose();
    for (const f of this.folders.values()) this.stop(f);
    this.folders.clear();
  }

  /**
   * Close the watch on a folder's storage dir (it is about to be, or was, deleted and renamed aside). The next `sync`,
   * fired by `StoreSet.resetFolder`, watches the new dir. Turn tracking restarts for that folder.
   */
  reset(folder: vscode.WorkspaceFolder): void {
    const key = folder.uri.toString();
    const f = this.folders.get(key);
    if (!f) return;
    this.stop(f);
    this.folders.delete(key);
  }

  private stop(f: FolderState): void {
    if (f.timer) clearTimeout(f.timer);
    f.watcher?.close();
  }

  /** Follow the open folders and each store's turn state; then look at the notices. */
  private sync(): void {
    const open = new Map(this.set.folders().map((f) => [f.uri.toString(), f]));
    for (const [key, f] of this.folders) {
      if (!open.has(key)) {
        this.stop(f);
        this.folders.delete(key);
      }
    }
    for (const [key, folder] of open) {
      const store = this.set.storeFor(folder);
      if (!store) continue;
      let f = this.folders.get(key);
      if (!f) {
        f = { running: false, turnStart: this.started, shown: false };
        this.folders.set(key, f);
        this.watch(folder, f);
      }
      const { track, newTurn } = nextTurn(f, { running: store.running, turnStartedAt: store.turnStartedAt, updatedAt: store.stateUpdatedAt }, Date.now());
      Object.assign(f, track);
      if (newTurn) f.shown = false;
    }
    this.check();
  }

  private watch(folder: vscode.WorkspaceFolder, f: FolderState): void {
    try {
      const dir = storageDirFor(folder.uri.fsPath, process.env);
      fs.mkdirSync(dir, { recursive: true });
      const gone = goneCheck(dir);
      f.watcher = fs.watch(dir, (event, name) => {
        if (gone(event, name)) {
          // Deleted by another window (Clean Up): watch the folder that takes its place.
          this.reset(folder);
          this.sync();
          return;
        }
        if (name && name !== 'notices.json') return;
        if (f.timer) clearTimeout(f.timer);
        f.timer = setTimeout(() => {
          f.timer = undefined;
          this.check();
        }, DEBOUNCE_MS);
      });
      f.watcher.on('error', (err) => this.out.appendLine(`notice watch error ${dir}: ${err.message}`));
    } catch (e) {
      this.out.appendLine(`cannot watch notices for ${folder.uri.fsPath}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  private check(): void {
    const tooltip: string[] = [];
    for (const [key, f] of this.folders) {
      const folder = this.set.folders().find((x) => x.uri.toString() === key);
      if (!folder) continue;
      const dir = storageDirFor(folder.uri.fsPath, process.env);
      const all = readNotices(dir);
      const current = turnNotices(all, f.turnStart);
      for (const n of current) tooltip.push(`${folder.name}: ${n.message}`);
      const fresh = noticesToShow(all, { turnStart: f.turnStart, muted: this.memento.get<string[]>(MUTED_KEY, []), shownThisTurn: f.shown, folder: folder.uri.fsPath });
      if (fresh.length === 0) continue;
      f.shown = true;
      void this.warn(folder, dir, fresh);
    }
    this.statusBar.setNotices(tooltip);
  }

  private async warn(folder: vscode.WorkspaceFolder, dir: string, fresh: Notice[]): Promise<void> {
    try {
      const pick = await vscode.window.showWarningMessage(warningText(folder.name, fresh), 'Show Log', "Don't Show Again", 'Dismiss');
      if (pick === 'Show Log') {
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(dir, 'hook.log')));
        await vscode.window.showTextDocument(doc);
      } else if (pick === "Don't Show Again") {
        const muted = this.memento.get<string[]>(MUTED_KEY, []);
        const norm = normalizeProjectDir(folder.uri.fsPath);
        if (!muted.some((m) => normalizeProjectDir(m) === norm)) await this.memento.update(MUTED_KEY, [...muted, norm]);
      }
    } catch (e) {
      this.out.appendLine(`notice warning failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}
