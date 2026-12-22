import * as path from 'node:path';
import * as vscode from 'vscode';
import type { PendingFile } from '../shared/types';
import type { HistoryFeed, HistoryRef } from './historyFeed';
import { historyElementId, historyItem, parseHistoryElement, type HistoryItem } from './historyModel';
import type { StoreSet } from './stores';

const SEP = '\u0001';

/** Tree element ids: root folder (multi-root only), directory, or pending file. */
export type ElementRef =
  | { kind: 'root'; folderKey: string }
  | { kind: 'dir'; folderKey: string; dirPath: string }
  | { kind: 'file'; folderKey: string; relPath: string };

export function parseElement(el: string): ElementRef | undefined {
  const [kind, folderKey, p] = el.split(SEP);
  if (kind === 'R' && folderKey) return { kind: 'root', folderKey };
  if (kind === 'D' && folderKey && p) return { kind: 'dir', folderKey, dirPath: p };
  if (kind === 'F' && folderKey && p) return { kind: 'file', folderKey, relPath: p };
  return undefined;
}

/** The entry a history row stands for; undefined for any other element. */
export function historyRefOf(el: string): HistoryRef | undefined {
  return parseHistoryElement(el);
}

const historyId = (folderKey: string) => ['G', folderKey].join(SEP);
const binariesId = (folderKey: string) => ['B', folderKey].join(SEP);
const rootId = (folderKey: string) => ['R', folderKey].join(SEP);
const dirId = (folderKey: string, dirPath: string) => ['D', folderKey, dirPath].join(SEP);
export const fileId = (folderKey: string, relPath: string) => ['F', folderKey, relPath].join(SEP);

interface Node {
  label: string;
  kind: 'root' | 'dir' | 'file' | 'binaries' | 'history' | 'entry';
  uri: vscode.Uri;
  parent: string | undefined;
  children: string[];
  file?: PendingFile;
  entry?: HistoryItem;
}

/** `+N −M`: lines added / removed across hunks. */
export function lineCounts(file: PendingFile): string {
  if (file.isBinary) return 'binary';
  let add = 0;
  let del = 0;
  for (const h of file.hunks) {
    add += h.curLines.length;
    del += h.baseLines.length;
  }
  return `+${add} −${del}`;
}

interface Trie {
  dirs: Map<string, Trie>;
  files: PendingFile[];
}

/** A prompt or restore. The running one has no Restore button, so it has another contextValue. */
function entryItem(el: string, entry: HistoryItem): vscode.TreeItem {
  const item = new vscode.TreeItem(entry.text, vscode.TreeItemCollapsibleState.None);
  item.id = el;
  item.description = [entry.time, entry.count, entry.running ? 'still running' : '', entry.note].filter(Boolean).join(' · ');
  item.iconPath = new vscode.ThemeIcon(entry.restore ? 'history' : 'comment');
  item.contextValue = entry.running ? 'historyRunning' : 'historyEntry';
  item.tooltip = [entry.prompt || entry.text, entry.summary, entry.note].filter(Boolean).join('\n');
  item.command = { command: 'claudeReview.showCheckpoint', title: 'Show Changes', arguments: [el] };
  return item;
}

export class ReviewTreeProvider implements vscode.TreeDataProvider<string>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<string | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private nodes = new Map<string, Node>();
  private roots: string[] = [];
  private readonly subs: { dispose(): void }[];

  constructor(private readonly set: StoreSet, private readonly history: HistoryFeed) {
    this.subs = [set.onDidChange(() => this.rebuild()), this.history.onDidChange(() => this.rebuild())];
    this.rebuild();
  }

  getChildren(el?: string): string[] {
    return el === undefined ? this.roots : this.nodes.get(el)?.children ?? [];
  }

  getParent(el: string): string | undefined {
    return this.nodes.get(el)?.parent;
  }

  getTreeItem(el: string): vscode.TreeItem {
    const n = this.nodes.get(el);
    if (!n) return new vscode.TreeItem('');
    if (n.kind === 'binaries') {
      const item = new vscode.TreeItem(n.label, vscode.TreeItemCollapsibleState.Collapsed);
      item.id = el;
      item.iconPath = vscode.ThemeIcon.Folder;
      item.contextValue = 'binaryGroup';
      return item;
    }
    if (n.kind === 'history') {
      const item = new vscode.TreeItem(n.label, vscode.TreeItemCollapsibleState.Collapsed);
      item.id = el;
      item.iconPath = new vscode.ThemeIcon('history');
      return item;
    }
    if (n.entry) return entryItem(el, n.entry);
    if (n.kind !== 'file' || !n.file) {
      const item = new vscode.TreeItem(n.label, vscode.TreeItemCollapsibleState.Expanded);
      item.id = el;
      item.resourceUri = n.uri;
      item.iconPath = vscode.ThemeIcon.Folder;
      return item;
    }
    const item = new vscode.TreeItem(n.label, vscode.TreeItemCollapsibleState.None);
    item.id = el;
    item.description = lineCounts(n.file);
    item.resourceUri = n.uri;
    item.contextValue = 'pendingFile';
    item.tooltip = `${n.file.relPath} — Claude: ${n.file.status}`;
    item.command = { command: 'claudeReview.openFile', title: 'Open Changes', arguments: [el] };
    return item;
  }

  dispose(): void {
    for (const s of this.subs) s.dispose();
    this.emitter.dispose();
  }

  private rebuild(): void {
    const nodes = new Map<string, Node>();
    const roots: string[] = [];
    const folders = this.set.folders();
    for (const folder of folders) {
      const store = this.set.storeFor(folder);
      const entries = this.history.entries(folder);
      if (!store || (store.files.length === 0 && entries.length === 0)) continue;
      const folderKey = folder.uri.toString();
      const trie: Trie = { dirs: new Map(), files: [] };
      const binaries: PendingFile[] = [];
      for (const f of store.files) {
        if (f.kind === 'binary') {
          binaries.push(f);
          continue;
        }
        const parts = f.relPath.split('/');
        let t = trie;
        for (const seg of parts.slice(0, -1)) {
          let next = t.dirs.get(seg);
          if (!next) t.dirs.set(seg, (next = { dirs: new Map(), files: [] }));
          t = next;
        }
        t.files.push(f);
      }
      let parent: string | undefined;
      if (folders.length > 1) {
        parent = rootId(folderKey);
        nodes.set(parent, { label: folder.name, kind: 'root', uri: folder.uri, parent: undefined, children: [] });
        roots.push(parent);
      }
      const top = this.emit(nodes, folder, folderKey, trie, '', parent);
      if (binaries.length > 0 && this.set.showBinaryFiles) {
        const gid = binariesId(folderKey);
        nodes.set(gid, { label: `Binary files (${binaries.length})`, kind: 'binaries', uri: folder.uri, parent, children: [] });
        for (const f of binaries) {
          const id = fileId(folderKey, f.relPath);
          nodes.set(id, { label: f.relPath, kind: 'file', uri: vscode.Uri.file(f.absPath), parent: gid, children: [], file: f });
          nodes.get(gid)!.children.push(id);
        }
        top.push(gid);
      }
      if (entries.length > 0) {
        const gid = historyId(folderKey);
        const group: Node = { label: 'History', kind: 'history', uri: folder.uri, parent, children: [] };
        nodes.set(gid, group);
        for (const e of entries) {
          const entry = historyItem(e, store.running, Date.now());
          const id = historyElementId(folderKey, entry.turnId);
          nodes.set(id, { label: entry.text, kind: 'entry', uri: folder.uri, parent: gid, children: [], entry });
          group.children.push(id);
        }
        top.push(gid);
      }
      if (!parent) roots.push(...top);
      else nodes.get(parent)!.children = top;
    }
    this.nodes = nodes;
    this.roots = roots;
    this.emitter.fire(undefined);
  }

  /** Children ids of the directory `dirPath`: compacted folders first, then files. */
  private emit(
    nodes: Map<string, Node>,
    folder: vscode.WorkspaceFolder,
    folderKey: string,
    t: Trie,
    dirPath: string,
    parent: string | undefined,
  ): string[] {
    const ids: string[] = [];
    for (const name of [...t.dirs.keys()].sort()) {
      let sub = t.dirs.get(name)!;
      const segs = [name];
      // Collapse single-child chains: a/b/c shown as one "a/b/c" folder row.
      while (sub.files.length === 0 && sub.dirs.size === 1) {
        const [n, s] = [...sub.dirs.entries()][0];
        segs.push(n);
        sub = s;
      }
      const full = dirPath ? `${dirPath}/${segs.join('/')}` : segs.join('/');
      const id = dirId(folderKey, full);
      const node: Node = {
        label: segs.join('/'),
        kind: 'dir',
        uri: vscode.Uri.joinPath(folder.uri, ...full.split('/')),
        parent,
        children: [],
      };
      nodes.set(id, node);
      node.children = this.emit(nodes, folder, folderKey, sub, full, id);
      ids.push(id);
    }
    for (const f of t.files) {
      const id = fileId(folderKey, f.relPath);
      nodes.set(id, {
        label: path.posix.basename(f.relPath),
        kind: 'file',
        uri: vscode.Uri.file(f.absPath),
        parent,
        children: [],
        file: f,
      });
      ids.push(id);
    }
    return ids;
  }
}
