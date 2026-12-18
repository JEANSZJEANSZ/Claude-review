import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { pidAlive, projectId, readRootMarker, storageDirFor, toRelPath } from '../shared/paths';
import type { PendingFile } from '../shared/types';
import type { CurrentFileIO } from '../store/io';
import { recordUserSave } from '../hook/userSaves';
import { ReviewStore } from '../store/store';
import { BASELINE_SCHEME } from './baselineProvider';

const DEBOUNCE_MS = 150;

interface Entry {
  folder: vscode.WorkspaceFolder;
  store: ReviewStore;
  disposables: vscode.Disposable[];
  timer: NodeJS.Timeout | undefined;
}

export interface PendingRef {
  folder: vscode.WorkspaceFolder;
  store: ReviewStore;
  file: PendingFile;
}

/**
 * One ReviewStore per workspace folder. Watches each folder's storage dir (where the hook
 * writes baselines and state.json) and refreshes the store, debounced. Fires `onDidChange`
 * after any store refresh.
 */
export class StoreSet implements vscode.Disposable {
  /** Keyed by folder URI string. */
  readonly stores = new Map<string, ReviewStore>();
  private readonly entries = new Map<string, Entry>();
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.emitter.event;
  private readonly subs: vscode.Disposable[] = [];

  constructor(
    private readonly io: CurrentFileIO,
    private readonly out: vscode.OutputChannel,
  ) {
    for (const f of vscode.workspace.workspaceFolders ?? []) this.add(f);
    this.subs.push(
      vscode.workspace.onDidChangeWorkspaceFolders((e) => {
        for (const f of e.removed) {
          this.remove(f);
          this.removeMarker(f);
        }
        for (const f of e.added) this.add(f);
        this.writeMarkers();
        this.emitter.fire();
      }),
      // The user editing or saving a pending file changes its hunks.
      vscode.workspace.onDidSaveTextDocument((d) => {
        this.onDocEvent(d.uri);
        this.recordSave(d.uri);
      }),
      vscode.workspace.onDidChangeTextDocument((e) => this.onDocEvent(e.document.uri)),
      // Showing / hiding binary files only changes the views, not what is captured.
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('claudeReview.showBinaryFiles')) this.emitter.fire();
      }),
    );
  }

  folders(): vscode.WorkspaceFolder[] {
    return [...this.entries.values()].map((e) => e.folder);
  }

  storeFor(folder: vscode.WorkspaceFolder): ReviewStore | undefined {
    return this.entries.get(folder.uri.toString())?.store;
  }

  /** All pending files across folders, folder order then relPath order. */
  pending(): PendingRef[] {
    const out: PendingRef[] = [];
    for (const e of this.entries.values()) {
      for (const file of e.store.files) out.push({ folder: e.folder, store: e.store, file });
    }
    return out;
  }

  /** `claudeReview.showBinaryFiles`: false hides binary files from every view (they are still captured and acted on). */
  get showBinaryFiles(): boolean {
    return vscode.workspace.getConfiguration('claudeReview').get<boolean>('showBinaryFiles', true);
  }

  /** What the views list: all pending files, minus binaries when they are hidden. */
  shown(): PendingRef[] {
    const all = this.pending();
    return this.showBinaryFiles ? all : all.filter((p) => p.file.kind !== 'binary');
  }

  /** Pending binary files the views currently hide. */
  hiddenBinaryCount(): number {
    return this.showBinaryFiles ? 0 : this.pending().filter((p) => p.file.kind === 'binary').length;
  }

  get running(): boolean {
    return [...this.entries.values()].some((e) => e.store.running);
  }

  /** Pending entry for a `file:` URI or a `claude-review:` (baseline / empty) URI, if any. */
  find(uri: vscode.Uri): PendingRef | undefined {
    let folder: vscode.WorkspaceFolder | undefined;
    let rel: string | undefined;
    if (uri.scheme === 'file') {
      folder = vscode.workspace.getWorkspaceFolder(uri);
      const e = folder && this.entries.get(folder.uri.toString());
      rel = e && toRelPath(e.folder.uri.fsPath, uri.fsPath);
    } else if (uri.scheme === BASELINE_SCHEME) {
      folder = this.folders().find((f) => projectId(f.uri.fsPath) === uri.query);
      rel = uri.path.replace(/^\//, '');
    }
    const e = folder && this.entries.get(folder.uri.toString());
    const file = e && rel !== undefined ? this.lookup(e.store, rel) : undefined;
    return e && file && { folder: e.folder, store: e.store, file };
  }

  /**
   * After a folder's storage was deleted: drop its store (and Review tab state), then add it again, which re-arms the
   * watcher and root.json marker. Nothing of the old store is kept, so no ghost changes show and no old state is written back.
   */
  resetFolder(folder: vscode.WorkspaceFolder): void {
    if (!this.entries.has(folder.uri.toString())) return;
    this.remove(folder);
    this.add(folder);
    this.emitter.fire();
  }

  refreshAll(): Promise<void> {
    return Promise.all([...this.entries.values()].map((e) => this.refreshEntry(e))).then(() => undefined);
  }

  dispose(): void {
    for (const f of this.folders()) {
      this.removeMarker(f);
      this.remove(f);
    }
    for (const s of this.subs) s.dispose();
    this.emitter.dispose();
  }

  private lookup(store: ReviewStore, rel: string): PendingFile | undefined {
    const norm = (s: string) => (process.platform === 'win32' ? s.toLowerCase() : s);
    return store.files.find((f) => norm(f.relPath) === norm(rel));
  }

  /** A save in an open folder may be the user's, not Claude's: note it in user-saves.json; the hook decides by window time. */
  private recordSave(uri: vscode.Uri): void {
    if (uri.scheme !== 'file') return;
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    const e = folder && this.entries.get(folder.uri.toString());
    if (!e) return;
    try {
      const relPath = toRelPath(e.folder.uri.fsPath, uri.fsPath);
      if (relPath) recordUserSave(storageDirFor(e.folder.uri.fsPath, process.env), relPath, Date.now());
    } catch (err) {
      this.out.appendLine(`cannot record editor save ${uri.fsPath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private onDocEvent(uri: vscode.Uri): void {
    const ref = this.find(uri);
    if (!ref) return;
    const e = this.entries.get(ref.folder.uri.toString());
    if (e) this.schedule(e);
  }

  private add(folder: vscode.WorkspaceFolder): void {
    const key = folder.uri.toString();
    if (this.entries.has(key)) return;
    const storageDir = storageDirFor(folder.uri.fsPath, process.env);
    const store = new ReviewStore({ projectDir: folder.uri.fsPath, storageDir, io: this.io, log: (m) => this.out.appendLine(m) });
    const entry: Entry = { folder, store, disposables: [], timer: undefined };
    entry.disposables.push(store.onDidChange(() => this.emitter.fire()));
    for (const w of this.watch(storageDir, () => this.schedule(entry))) {
      entry.disposables.push({ dispose: () => w.close() });
    }
    this.entries.set(key, entry);
    this.stores.set(key, store);
    this.writeMarkers();
    void this.refreshEntry(entry);
  }

  /**
   * root.json marks each open folder's storage dir as a review root, so the hook can route edits
   * from another folder's Claude session here. It lists one entry per live extension host (pid), so a
   * window closing never removes another window's marker and a dead pid never routes.
   */
  private writeMarkers(): void {
    const siblings = this.folders().map((f) => f.uri.fsPath);
    for (const projectDir of siblings) this.updateMarker(projectDir, (owners) => ({ ...owners, [String(process.pid)]: siblings }));
  }

  private removeMarker(folder: vscode.WorkspaceFolder): void {
    this.updateMarker(folder.uri.fsPath, (owners) => {
      const { [String(process.pid)]: _own, ...rest } = owners;
      return rest;
    });
  }

  /** Read-modify-write root.json (tmp + rename); deleted when no live owner remains. */
  private updateMarker(projectDir: string, change: (owners: Record<string, string[]>) => Record<string, string[]>): void {
    const dir = storageDirFor(projectDir, process.env);
    const file = path.join(dir, 'root.json');
    try {
      const current = readRootMarker(dir).owners;
      const alive: Record<string, string[]> = {};
      for (const [pid, sib] of Object.entries(current)) if (pidAlive(Number(pid))) alive[pid] = sib;
      const owners = change(alive);
      if (Object.keys(owners).length === 0) {
        fs.rmSync(file, { force: true });
        return;
      }
      const outer: Record<string, { siblings: string[] }> = {};
      for (const [pid, siblings] of Object.entries(owners)) outer[pid] = { siblings };
      fs.mkdirSync(dir, { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ projectDir, owners: outer }));
      fs.renameSync(tmp, file);
    } catch (e) {
      this.out.appendLine(`cannot update root.json for ${projectDir}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  private remove(folder: vscode.WorkspaceFolder): void {
    const key = folder.uri.toString();
    const e = this.entries.get(key);
    if (!e) return;
    if (e.timer) clearTimeout(e.timer);
    e.timer = undefined;
    for (const d of e.disposables) d.dispose();
    this.entries.delete(key);
    this.stores.delete(key);
  }

  /** fs.watch needs the dir to exist; recursive watch is unavailable on some platforms. */
  private watch(storageDir: string, onEvent: () => void): fs.FSWatcher[] {
    const watchers: fs.FSWatcher[] = [];
    const start = (dir: string, recursive: boolean) => {
      const w = fs.watch(dir, { recursive }, onEvent);
      w.on('error', (err) => this.out.appendLine(`watch error ${dir}: ${err.message}`));
      watchers.push(w);
    };
    try {
      fs.mkdirSync(storageDir, { recursive: true });
      try {
        start(storageDir, true);
      } catch {
        const baselines = path.join(storageDir, 'baselines');
        fs.mkdirSync(baselines, { recursive: true });
        start(storageDir, false);
        start(baselines, false);
      }
    } catch (e) {
      this.out.appendLine(`cannot watch ${storageDir}: ${e instanceof Error ? e.message : String(e)}`);
    }
    return watchers;
  }

  private schedule(e: Entry): void {
    if (e.timer) clearTimeout(e.timer);
    e.timer = setTimeout(() => {
      e.timer = undefined;
      if (this.entries.get(e.folder.uri.toString()) === e) void this.refreshEntry(e);
    }, DEBOUNCE_MS);
  }

  private async refreshEntry(e: Entry): Promise<void> {
    try {
      await e.store.refresh();
    } catch (err) {
      this.out.appendLine(`refresh failed for ${e.folder.uri.fsPath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
