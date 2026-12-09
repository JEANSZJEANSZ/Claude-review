import * as path from 'node:path';
import * as vscode from 'vscode';
import { projectId } from '../shared/paths';
import type { Hunk } from '../shared/types';
import { BASELINE_SCHEME, baselineUri, emptyUri } from './baselineProvider';
import { hunkLensLine, hunkStartLine } from './codeLens';
import { DiffSettings } from './diffSettings';
import type { PendingRef, StoreSet } from './stores';

/** State captured before a resolve op, so `finishAdvance` can pick the next change by order. */
export interface AdvanceToken {
  ref: PendingRef;
  /** Index the resolved hunk had among the file's hunks (undefined for a whole-file op). */
  index?: number;
  column: vscode.ViewColumn | undefined;
  /** Reviewable files before the op, in review order. */
  before: PendingRef[];
}

const sameFile = (a: PendingRef, b: PendingRef) => a.store === b.store && a.file.relPath === b.file.relPath;
const reviewable = (p: PendingRef) => p.file.status === 'deleted' || p.file.isBinary || p.file.hunks.length > 0;

/** Inline diff editor review of one pending file, hunk navigation, and the settings that go with it. */
export class HunkView implements vscode.Disposable {
  private readonly diffSettings: DiffSettings;
  private closeChain: Promise<unknown> = Promise.resolve();
  /** > 0 while a resolve op runs: closing review tabs waits until the next change is open (keeps the group alive). */
  private advancing = 0;
  private readonly subs: vscode.Disposable[] = [];

  constructor(
    private readonly ctx: vscode.ExtensionContext,
    private readonly set: StoreSet,
  ) {
    this.diffSettings = new DiffSettings(ctx.globalState);
    this.subs.push(
      vscode.window.tabGroups.onDidChangeTabs(() => void this.syncSettings()),
      vscode.window.onDidChangeActiveTextEditor(() => this.updateContext()),
      set.onDidChange(() => {
        this.updateContext();
        void this.closeResolved(true);
      }),
    );
    this.updateContext();
    void this.syncSettings(); // also restores settings left over by a crash
  }

  dispose(): void {
    for (const s of this.subs) s.dispose();
    this.diffSettings.dispose();
  }

  /** Leave as a settings owner and wait for the restore (used by `deactivate`). */
  shutdown(): Promise<void> {
    return this.diffSettings.release();
  }

  /** Open the review view: inline diff vs the baseline (or a plain editor when there is no text baseline). */
  async show(ref: PendingRef, opts: { line?: number; viewColumn?: vscode.ViewColumn } = {}): Promise<void> {
    const fileUri = vscode.Uri.file(ref.file.absPath);
    const title = `${path.posix.basename(ref.file.relPath)} (Claude changes)`;
    const left = baselineUri(ref.folder, ref.file.relPath);
    if (ref.file.isBinary) {
      await vscode.commands.executeCommand('vscode.open', fileUri, opts.viewColumn);
      return;
    }
    const right = ref.file.status === 'deleted' ? emptyUri(ref.folder, ref.file.relPath) : fileUri;
    await vscode.commands.executeCommand('vscode.diff', left, right, title, opts.viewColumn === undefined ? undefined : { viewColumn: opts.viewColumn });
    if (opts.line !== undefined) {
      const editor = await this.waitForEditor(ref);
      if (editor) this.reveal(editor, opts.line);
    }
  }

  /** Pending file behind the active editor (either side of a review diff). */
  /**
   * Whether the focused tab (active tab of the active group) shows `ref`'s file, as a review diff or plain editor.
   * Unlike `activeTextEditor`, this is false while a webview such as the review page has focus (Cursor keeps
   * reporting the last text editor as active then).
   */
  focusedOn(ref: PendingRef): boolean {
    const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
    const uri =
      input instanceof vscode.TabInputTextDiff ? input.modified : input instanceof vscode.TabInputText ? input.uri : undefined;
    const r = uri && this.set.find(uri);
    return !!r && r.store === ref.store && r.file.relPath === ref.file.relPath;
  }

  activeRef(): PendingRef | undefined {
    const uri = vscode.window.activeTextEditor?.document.uri;
    return uri && this.set.find(uri);
  }

  /**
   * The hunk containing the cursor; else the hunk whose lens line (the first unchanged line below it) is the cursor line;
   * else the nearest one below it; undefined when there is none.
   */
  hunkAtCursor(ref: PendingRef): Hunk | undefined {
    const hunks = ref.file.hunks;
    // A deleted file has no `file:` editor and a single hunk (the whole file).
    if (ref.file.status === 'deleted') return hunks[0];
    const editor = this.fileEditor(ref);
    if (!editor) return undefined;
    const line = editor.selection.active.line;
    return (
      hunks.find((h) => line >= h.curStart && line < h.curStart + Math.max(h.curLines.length, 1)) ??
      hunks.find((h) => hunkLensLine(editor.document, h) === line) ??
      hunks.find((h) => h.curStart > line)
    );
  }

  /** Call before a resolve op (accept/reject of a hunk or file); pair with `finishAdvance` in a `finally`. */
  beginAdvance(ref: PendingRef, hunkId?: string): AdvanceToken {
    this.advancing++;
    const index = hunkId === undefined ? undefined : ref.file.hunks.findIndex((h) => h.id === hunkId);
    const tab = this.reviewTabs().find((t) => {
      const r = this.set.find((t.input as vscode.TabInputTextDiff).original);
      return r && sameFile(r, ref);
    });
    const groups = vscode.window.tabGroups;
    let column = (tab ? groups.all.find((g) => g.tabs.includes(tab)) : undefined)?.viewColumn;
    if (column === undefined) {
      // From the overview (a webview) or the tree: beside it, not on top of it.
      const input = groups.activeTabGroup.activeTab?.input;
      const onWebview = input instanceof vscode.TabInputWebview;
      column = onWebview ? (groups.all.find((g) => g !== groups.activeTabGroup)?.viewColumn ?? vscode.ViewColumn.Beside) : undefined;
    }
    return { ref, index: index === undefined || index < 0 ? undefined : index, column, before: this.set.pending().filter(reviewable) };
  }

  /**
   * After the op: go to the next change (below, else next pending file, else wrap, else `onNone`), then close the
   * resolved tabs. `ok` false (the op failed) only releases the hold.
   */
  async finishAdvance(tok: AdvanceToken, ok: boolean, onNone: () => void): Promise<void> {
    let moved = false;
    try {
      await this.closeChain;
      if (ok) {
        moved = await this.goNext(tok);
        if (!moved) onNone();
      }
    } finally {
      this.advancing--;
    }
    await this.closeResolved(!ok);
  }

  private async goNext(tok: AdvanceToken): Promise<boolean> {
    const now = this.set.pending().filter(reviewable);
    const same = now.find((p) => sameFile(p, tok.ref));
    const lineOf = (p: PendingRef, i: number) => {
      const editor = this.fileEditor(p);
      const h = p.file.hunks[i];
      return editor && h ? { editor, line: hunkStartLine(editor.document, h) } : undefined;
    };
    if (same && tok.index !== undefined && tok.index < same.file.hunks.length) {
      const hit = lineOf(same, tok.index);
      if (hit) {
        this.reveal(hit.editor, hit.line);
        return true;
      }
    }
    const at = tok.before.findIndex((p) => sameFile(p, tok.ref));
    const order = [...tok.before.slice(at + 1), ...tok.before.slice(0, Math.max(at, 0))];
    for (const p of order) {
      const target = now.find((n) => sameFile(n, p));
      if (!target) continue;
      await this.show(target, { line: target.file.hunks[0]?.curStart, viewColumn: tok.column });
      return true;
    }
    if (same && same.file.hunks.length > 0) {
      const hit = lineOf(same, 0);
      if (hit) {
        this.reveal(hit.editor, hit.line);
        return true;
      }
      await this.show(same, { line: same.file.hunks[0].curStart, viewColumn: tok.column });
      return true;
    }
    return false;
  }

  /** Next (dir 1) / previous (dir -1) hunk; past the end, the first/last hunk of the next/previous pending file. */
  async step(dir: 1 | -1): Promise<boolean> {
    const here = this.activeRef();
    if (!here) return false;
    const editor = this.fileEditor(here);
    const cursor = editor?.selection.active.line;
    if (editor && cursor !== undefined) {
      const lines = here.file.hunks.map((h) => hunkStartLine(editor.document, h));
      const hit = dir > 0 ? lines.find((l) => l > cursor) : [...lines].reverse().find((l) => l < cursor);
      if (hit !== undefined) {
        this.reveal(editor, hit);
        return true;
      }
    }
    const all = this.set.pending().filter((p) => p.file.status === 'deleted' || p.file.hunks.length > 0);
    const i = all.findIndex((p) => p.store === here.store && p.file.relPath === here.file.relPath);
    const order = dir > 0 ? [...all.slice(i + 1), ...all.slice(0, i + 1)] : [...all.slice(0, i).reverse(), ...all.slice(i).reverse()];
    const target = order.find((p) => !p.file.isBinary);
    if (!target) return false;
    const hunks = target.file.hunks;
    const h = dir > 0 ? hunks[0] : hunks[hunks.length - 1];
    if (editor && target.store === here.store && target.file.relPath === here.file.relPath) {
      if (h) this.reveal(editor, hunkStartLine(editor.document, h));
    } else {
      await this.show(target, { line: h?.curStart });
    }
    return true;
  }

  private reveal(editor: vscode.TextEditor, line: number): void {
    const pos = new vscode.Position(line, 0);
    editor.selection = new vscode.Selection(pos, pos);
    editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
  }

  /** The `file:` text editor of a pending file, if visible (the modified side of the diff, or a normal editor). */
  private fileEditor(ref: PendingRef): vscode.TextEditor | undefined {
    return vscode.window.visibleTextEditors.find(
      (e) => e.document.uri.scheme === 'file' && this.set.find(e.document.uri)?.file.absPath === ref.file.absPath,
    );
  }

  private async waitForEditor(ref: PendingRef): Promise<vscode.TextEditor | undefined> {
    for (let i = 0; i < 40; i++) {
      const e = this.fileEditor(ref);
      if (e) return e;
      await new Promise((r) => setTimeout(r, 50));
    }
    return undefined;
  }

  private reviewTabs(): vscode.Tab[] {
    return vscode.window.tabGroups.all
      .flatMap((g) => g.tabs)
      .filter((t) => t.input instanceof vscode.TabInputTextDiff && t.input.original.scheme === BASELINE_SCHEME);
  }

  /** `claudeReview.fileHasHunks`: the active editor's file can be reviewed (hunks, or file-level for deleted/binary). */
  private updateContext(): void {
    const uri = vscode.window.activeTextEditor?.document.uri;
    const ref = uri && this.set.find(uri);
    const has = !!ref && (ref.file.status === 'deleted' || ref.file.isBinary || ref.file.hunks.length > 0);
    void vscode.commands.executeCommand('setContext', 'claudeReview.fileHasHunks', has);
  }

  /** Close review tabs of files that are resolved (or gone) and show the file normally instead. */
  private closeResolved(reopen: boolean): Promise<void> {
    const run = this.closeChain.then(async () => {
      if (this.set.running || this.advancing > 0) return; // a file may be hidden transiently while Claude edits
      for (const tab of this.reviewTabs()) {
        const input = tab.input as vscode.TabInputTextDiff;
        const ref = this.set.find(input.original);
        if (ref && (ref.file.status === 'deleted' || (!ref.file.isBinary && ref.file.hunks.length > 0))) continue;
        const fileUri = this.fileUriOf(input.original);
        // Reopen the plain file only if the user was looking at this diff (active tab of the focused group), not
        // when it merely sat behind the review page in its group.
        const doReopen = reopen && tab.isActive && tab.group.isActive && fileUri && (await this.exists(fileUri));
        await vscode.window.tabGroups.close(tab);
        if (doReopen) await vscode.window.showTextDocument(fileUri);
      }
    });
    this.closeChain = run.catch(() => undefined);
    return run;
  }

  private fileUriOf(baseline: vscode.Uri): vscode.Uri | undefined {
    const folder = this.set.folders().find((f) => projectId(f.uri.fsPath) === baseline.query);
    return folder && vscode.Uri.joinPath(folder.uri, ...baseline.path.replace(/^\//, '').split('/'));
  }

  private async exists(uri: vscode.Uri): Promise<boolean> {
    try {
      await vscode.workspace.fs.stat(uri);
      return true;
    } catch {
      return false;
    }
  }

  /** Inline mode + diff CodeLens while a review tab is open; restore the user's values after. */
  private syncSettings(): Promise<void> {
    return this.diffSettings.sync(this.reviewTabs().length > 0).catch(() => undefined);
  }
}
