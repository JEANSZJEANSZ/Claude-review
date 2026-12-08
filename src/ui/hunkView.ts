import * as path from 'node:path';
import * as vscode from 'vscode';
import { projectId } from '../shared/paths';
import type { Hunk } from '../shared/types';
import { BASELINE_SCHEME, baselineUri, emptyUri } from './baselineProvider';
import { hunkLensLine, hunkStartLine } from './codeLens';
import type { PendingRef, StoreSet } from './stores';

/** Settings flipped (globally) while a review diff tab is open. */
const DIFF_SETTINGS: Record<string, boolean> = {
  'diffEditor.renderSideBySide': false,
  'diffEditor.codeLens': true,
};
const SAVED_KEY = 'claudeReview.savedDiffSettings';
type Saved = Record<string, { had: boolean; value: unknown }>;

/** Inline diff editor review of one pending file, hunk navigation, and the settings that go with it. */
export class HunkView implements vscode.Disposable {
  private cfgChain: Promise<unknown> = Promise.resolve();
  private closeChain: Promise<unknown> = Promise.resolve();
  private readonly subs: vscode.Disposable[] = [];

  constructor(
    private readonly ctx: vscode.ExtensionContext,
    private readonly set: StoreSet,
  ) {
    this.subs.push(
      vscode.window.tabGroups.onDidChangeTabs(() => void this.syncSettings()),
      vscode.window.onDidChangeActiveTextEditor(() => this.updateContext()),
      set.onDidChange(() => {
        this.updateContext();
        void this.closeResolved();
      }),
    );
    this.updateContext();
    void this.syncSettings(); // also restores settings left over by a crash
  }

  dispose(): void {
    for (const s of this.subs) s.dispose();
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

  /** After `resolved` was accepted/rejected: put the cursor on the next remaining hunk. */
  advance(ref: PendingRef, resolved: Hunk): void {
    const now = this.set.pending().find((p) => p.store === ref.store && p.file.relPath === ref.file.relPath);
    const editor = now && this.fileEditor(now);
    const next = now?.file.hunks.find((h) => h.curStart >= resolved.curStart);
    if (editor && next) this.reveal(editor, hunkStartLine(editor.document, next));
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
  private closeResolved(): Promise<void> {
    const run = this.closeChain.then(async () => {
      if (this.set.running) return; // a file may be hidden transiently while Claude edits
      for (const tab of this.reviewTabs()) {
        const input = tab.input as vscode.TabInputTextDiff;
        const ref = this.set.find(input.original);
        if (ref && (ref.file.status === 'deleted' || (!ref.file.isBinary && ref.file.hunks.length > 0))) continue;
        const fileUri = this.fileUriOf(input.original);
        const reopen = tab.isActive && fileUri && (await this.exists(fileUri));
        await vscode.window.tabGroups.close(tab);
        if (reopen) await vscode.window.showTextDocument(fileUri);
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
    const run = this.cfgChain.then(async () => {
      const open = this.reviewTabs().length > 0;
      const saved = this.ctx.globalState.get<Saved>(SAVED_KEY);
      const cfg = vscode.workspace.getConfiguration();
      if (open && !saved) {
        const record: Saved = {};
        for (const [key, value] of Object.entries(DIFF_SETTINGS)) {
          if (cfg.get(key) === value) continue;
          const prior = cfg.inspect(key)?.globalValue;
          record[key] = { had: prior !== undefined, value: prior };
        }
        if (Object.keys(record).length === 0) return;
        await this.ctx.globalState.update(SAVED_KEY, record); // record first: a crash can still restore
        for (const key of Object.keys(record)) await cfg.update(key, DIFF_SETTINGS[key], vscode.ConfigurationTarget.Global);
      } else if (!open && saved) {
        for (const [key, s] of Object.entries(saved)) {
          await cfg.update(key, s.had ? s.value : undefined, vscode.ConfigurationTarget.Global);
        }
        await this.ctx.globalState.update(SAVED_KEY, undefined);
      }
    });
    this.cfgChain = run.catch(() => undefined);
    return run;
  }
}
