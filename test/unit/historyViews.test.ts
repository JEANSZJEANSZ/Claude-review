// The tree and the Review tab's message handling and auto-close, with a small stand-in for VS Code.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const vs = vi.hoisted(() => ({ executed: [] as unknown[][], disposed: 0, html: '' }));

vi.mock('vscode', () => {
  class TreeItem {
    constructor(public label: string, public collapsibleState: number) {}
  }
  class ThemeIcon {
    static Folder = new ThemeIcon('folder');
    constructor(public id: string) {}
  }
  class EventEmitter {
    event = () => ({ dispose() {} });
    fire() {}
    dispose() {}
  }
  const uri = (s: string) => ({ toString: () => s, fsPath: s });
  return {
    TreeItem,
    ThemeIcon,
    EventEmitter,
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    ViewColumn: { Active: -1 },
    ColorThemeKind: { Light: 1, Dark: 2 },
    Uri: { file: uri, joinPath: (base: { toString(): string }, ...p: string[]) => uri([base.toString(), ...p].join('/')) },
    commands: { executeCommand: (...args: unknown[]) => void vs.executed.push(args) },
    workspace: { getConfiguration: () => ({ get: () => undefined }) },
    extensions: { all: [] },
    window: {
      activeColorTheme: { kind: 2 },
      onDidChangeActiveColorTheme: () => ({ dispose() {} }),
      createWebviewPanel: () => ({
        reveal() {},
        dispose() {
          vs.disposed++;
        },
        onDidDispose() {},
        webview: {
          cspSource: 'csp',
          set html(h: string) {
            vs.html = h;
          },
          onDidReceiveMessage() {},
          postMessage() {},
        },
      }),
    },
  };
});

import type { HistoryEntry } from '../../src/store/history';
import { historyElementId } from '../../src/ui/historyModel';
import { OverviewPanel } from '../../src/ui/overview';
import { historyRefOf, ReviewTreeProvider } from '../../src/ui/tree';

const folder = { name: 'ws', index: 0, uri: { toString: () => 'file:///ws', fsPath: '/ws' } };
const past = (turnId: string, endedAt: number | undefined = 2): HistoryEntry => ({
  record: { version: 1, turnId, kind: 'turn', startedAt: 1, endedAt, prompt: 'Add login' },
  files: [{ relPath: 'a.ts', status: 'modified' }],
  unreadable: 0,
});

let entries: HistoryEntry[];
let files: unknown[];
let running: boolean;
let listeners: (() => void)[];
const changed = () => listeners.forEach((l) => l());
const set = {
  get running() {
    return running;
  },
  showBinaryFiles: true,
  folders: () => [folder],
  storeFor: () => ({ running, files, baselineText: () => undefined }),
  pending: () => files.map((file) => ({ folder, file, store: { baselineText: () => undefined } })),
  onDidChange: (l: () => void) => {
    listeners.push(l);
    return { dispose() {} };
  },
};
const feed = { entries: () => entries, onDidChange: () => ({ dispose() {} }) };
const pendingFile = { relPath: 'a.ts', absPath: '/ws/a.ts', status: 'modified', isBinary: false, kind: 'text', hunks: [] };

beforeEach(() => {
  entries = [];
  files = [];
  running = false;
  listeners = [];
  vs.executed.length = 0;
  vs.disposed = 0;
  vs.html = '';
});

describe('history in the tree', () => {
  const tree = () => new ReviewTreeProvider(set as never, feed as never);

  it('is empty, so the welcome text shows, for a folder without changes and history', () => {
    expect(tree().getChildren()).toEqual([]);
  });

  it('has a collapsed History node after the files, with a row per entry', () => {
    files = [pendingFile];
    entries = [past('t2'), past('t1')];
    const t = tree();
    const roots = t.getChildren();
    expect(roots).toHaveLength(2);
    expect(t.getTreeItem(roots[1])).toMatchObject({ label: 'History', collapsibleState: 1 });
    const rows = t.getChildren(roots[1]);
    expect(rows).toEqual([historyElementId('file:///ws', 't2'), historyElementId('file:///ws', 't1')]);
    expect(t.getParent(rows[0])).toBe(roots[1]);
    expect(t.getTreeItem(rows[0])).toMatchObject({
      label: 'Add login',
      contextValue: 'historyEntry',
      command: { command: 'claudeReview.showCheckpoint', arguments: [rows[0]] },
    });
    expect(historyRefOf(rows[0])).toEqual({ folderKey: 'file:///ws', turnId: 't2' });
    expect(historyRefOf(roots[1])).toBeUndefined();
  });

  it('shows the history of a folder with nothing pending', () => {
    entries = [past('t1')];
    expect(tree().getChildren()).toHaveLength(1);
  });

  it('gives the running turn no Restore button', () => {
    running = true;
    entries = [{ ...past('t1'), record: { ...past('t1').record, endedAt: undefined } }];
    const t = tree();
    expect(t.getTreeItem(t.getChildren(t.getChildren()[0])[0])).toMatchObject({ contextValue: 'historyRunning' });
  });
});

describe('history in the Review tab', () => {
  const open = () => {
    const panel = new OverviewPanel(set as never, feed as never);
    panel.show();
    return panel;
  };
  const resolveAll = () => {
    files = [];
    changed();
    vi.advanceTimersByTime(5000);
  };
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('runs the commands with the folder and turn, and ignores other message fields', () => {
    const panel = open();
    panel.handle({ type: 'restore', folderKey: 'file:///ws', turnId: 't1' });
    panel.handle({ type: 'showCheckpoint', folderKey: 'file:///ws', turnId: 't1' });
    panel.handle({ type: 'restore', folderKey: 'file:///ws' });
    panel.handle({ type: 'restore', folderKey: 1, turnId: 't1' });
    expect(vs.executed).toEqual([
      ['claudeReview.restoreCheckpoint', { folderKey: 'file:///ws', turnId: 't1' }],
      ['claudeReview.showCheckpoint', { folderKey: 'file:///ws', turnId: 't1' }],
    ]);
  });

  it('opens with history and nothing pending, and stays open', () => {
    entries = [past('t1')];
    open();
    changed();
    vi.advanceTimersByTime(5000);
    expect(vs.html).toContain('<details class="history"');
    expect(vs.disposed).toBe(0);
  });

  it('closes after the last file when History is closed', () => {
    files = [pendingFile];
    entries = [past('t1')];
    open();
    resolveAll();
    expect(vs.disposed).toBe(1);
  });

  it('stays open while History is open, also when it is opened just before the tab would close', () => {
    files = [pendingFile];
    entries = [past('t1')];
    const panel = open();
    files = [];
    changed();
    panel.handle({ type: 'history', folderKey: 'file:///ws', open: true });
    vi.advanceTimersByTime(5000);
    changed();
    vi.advanceTimersByTime(5000);
    expect(vs.disposed).toBe(0);
    panel.handle({ type: 'history', folderKey: 'file:///ws', open: false });
    changed();
    vi.advanceTimersByTime(5000);
    expect(vs.disposed).toBe(1);
  });
});
