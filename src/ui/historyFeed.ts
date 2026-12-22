import type * as vscode from 'vscode';
import { storageDirFor } from '../shared/paths';
import { listHistory, type HistoryEntry } from '../store/history';

/** Names an entry in a command or a page message: the folder's URI string and the entry's id. */
export interface HistoryRef {
  folderKey: string;
  turnId: string;
}

/** The part of StoreSet that the feed uses. */
interface Folders {
  folders(): vscode.WorkspaceFolder[];
  storeFor(folder: vscode.WorkspaceFolder): { running: boolean; stateUpdatedAt: string; turnStartedAt: number | undefined } | undefined;
  onDidChange(listener: () => void): { dispose(): void };
}

interface Loaded {
  /** The state the entries were read for: a new one means they may have changed. */
  key: string;
  entries: readonly HistoryEntry[];
}

/** The history of every open folder, read again when a turn starts or ends. The Review tab, the tree and the commands share it. */
export class HistoryFeed implements vscode.Disposable {
  private readonly loaded = new Map<string, Loaded>();
  private readonly listeners = new Set<() => void>();
  private readonly sub: { dispose(): void };
  private chain: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(
    private readonly set: Folders,
    private readonly log: (message: string) => void = () => undefined,
  ) {
    this.sub = set.onDidChange(() => void this.update(false));
    void this.update(false);
  }

  /** Newest first; empty until it was read. */
  entries(folder: vscode.WorkspaceFolder): readonly HistoryEntry[] {
    return this.loaded.get(folder.uri.toString())?.entries ?? [];
  }

  find(ref: HistoryRef): { folder: vscode.WorkspaceFolder; entry: HistoryEntry } | undefined {
    const folder = this.set.folders().find((f) => f.uri.toString() === ref.folderKey);
    const entry = folder && this.entries(folder).find((e) => e.record.turnId === ref.turnId);
    return folder && entry && { folder, entry };
  }

  /** Read it again now: after a restore, or when a summary was written. */
  reload(): Promise<void> {
    return this.update(true);
  }

  onDidChange(listener: () => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => void this.listeners.delete(listener) };
  }

  dispose(): void {
    this.disposed = true;
    this.sub.dispose();
    this.listeners.clear();
  }

  /** While Claude works, every tool call changes the state: then only a new turn counts. */
  private keyOf(folder: vscode.WorkspaceFolder): string | undefined {
    const s = this.set.storeFor(folder);
    if (!s) return undefined;
    return s.running ? `running ${s.turnStartedAt}` : `idle ${s.stateUpdatedAt}`;
  }

  private update(force: boolean): Promise<void> {
    this.chain = this.chain.then(async () => {
      if (this.disposed) return;
      let changed = false;
      const folders = this.set.folders();
      for (const key of [...this.loaded.keys()]) {
        if (folders.some((f) => f.uri.toString() === key)) continue;
        this.loaded.delete(key);
        changed = true;
      }
      for (const folder of folders) {
        const id = folder.uri.toString();
        const key = this.keyOf(folder);
        const old = this.loaded.get(id);
        if (key === undefined || (!force && old?.key === key)) continue;
        try {
          const entries = await listHistory(storageDirFor(folder.uri.fsPath));
          changed ||= JSON.stringify(old?.entries ?? []) !== JSON.stringify(entries);
          this.loaded.set(id, { key, entries });
        } catch (e) {
          this.log(`history: cannot read it for ${folder.uri.fsPath}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      if (!changed || this.disposed) return;
      for (const l of [...this.listeners]) {
        try {
          l();
        } catch (e) {
          this.log(`history: a view failed to update: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    });
    return this.chain;
  }
}
