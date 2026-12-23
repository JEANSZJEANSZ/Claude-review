import * as fs from 'node:fs';
import path from 'node:path';
import type * as vscode from 'vscode';
import { historyDir, isTurnId, turnPath } from '../shared/history';
import { storageDirFor } from '../shared/paths';
import { listHistory, type HistoryEntry } from '../store/history';
import { goneCheck } from './watchPlan';

const DEBOUNCE_MS = 150;
/** Newest history entries whose own folder is watched on Linux: there turn.json is written after the folder is made. */
const WATCHED_ENTRIES = 3;

/** Entry names, oldest first; none when the folder is not there or cannot be listed. */
async function entryNames(dir: string): Promise<string[]> {
  try {
    return (await fs.promises.readdir(dir)).filter(isTurnId).sort();
  } catch {
    return [];
  }
}

/** Changes when an entry is added, removed or ended. Only names and times are read, no copies. */
async function fingerprint(storageDir: string, names: string[]): Promise<string> {
  const parts = await Promise.all(
    names.map((n) =>
      fs.promises.stat(turnPath(storageDir, n)).then(
        (s) => `${n}:${s.mtimeMs}:${s.size}`,
        () => n,
      ),
    ),
  );
  return parts.join();
}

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
  /** Linux only, by folder watched. */
  private readonly watchers = new Map<string, fs.FSWatcher>();
  private timer: NodeJS.Timeout | undefined;
  private disposed = false;

  constructor(
    private readonly set: Folders,
    private readonly log: (message: string) => void = () => undefined,
    private readonly platform: NodeJS.Platform = process.platform,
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
    if (this.timer) clearTimeout(this.timer);
    for (const dir of [...this.watchers.keys()]) this.unwatch(dir);
    this.listeners.clear();
  }

  /**
   * The storage watch of StoreSet covers the whole folder on Windows and macOS. On Linux it does not see inside
   * `history/`, so that folder and its newest entries get their own watches.
   */
  private watch(dirs: Set<string>): void {
    for (const dir of [...this.watchers.keys()]) if (!dirs.has(dir)) this.unwatch(dir);
    for (const dir of dirs) {
      if (this.disposed || this.watchers.has(dir)) continue;
      try {
        const gone = goneCheck(dir);
        const w = fs.watch(dir, (event, name) => {
          // A watch on a deleted folder stays dead: drop it, the next update watches the folder that is there then.
          if (gone(event, name)) this.unwatch(dir);
          this.schedule();
        });
        w.on('error', () => {
          this.unwatch(dir);
          this.schedule();
        });
        this.watchers.set(dir, w);
      } catch (e) {
        // Not there (yet): its parent's watch reports when it is.
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') this.log(`history: cannot watch ${dir}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }

  private unwatch(dir: string): void {
    this.watchers.get(dir)?.close();
    this.watchers.delete(dir);
  }

  private schedule(): void {
    if (this.disposed) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.update(false);
    }, DEBOUNCE_MS);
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
      const watched = new Set<string>();
      for (const folder of folders) {
        const id = folder.uri.toString();
        const state = this.keyOf(folder);
        if (state === undefined) continue;
        const storageDir = storageDirFor(folder.uri.fsPath);
        const dir = historyDir(storageDir);
        const names = await entryNames(dir);
        if (this.platform === 'linux') {
          // Watched before the times are read, so that a write in between is not lost.
          watched.add(dir);
          for (const n of names.slice(-WATCHED_ENTRIES)) watched.add(path.join(dir, n));
          this.watch(new Set([...this.watchers.keys(), ...watched]));
        }
        // Another window's restore and the end of another chat's prompt leave the state of this window as it was.
        const key = `${state} ${await fingerprint(storageDir, names)}`;
        const old = this.loaded.get(id);
        if (!force && old?.key === key) continue;
        try {
          const entries = await listHistory(storageDir);
          changed ||= JSON.stringify(old?.entries ?? []) !== JSON.stringify(entries);
          this.loaded.set(id, { key, entries });
        } catch (e) {
          this.log(`history: cannot read it for ${folder.uri.fsPath}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      if (this.platform === 'linux') this.watch(watched);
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
