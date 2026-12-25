import * as vscode from 'vscode';
import type { HunkView } from './hunkView';
import type { PendingRef, StoreSet } from './stores';

/** `Claude i/N` status item: the change at/below the cursor among all pending changes. Click = next change. */
export class PositionStatus implements vscode.Disposable {
  private readonly item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 99);
  private readonly subs: vscode.Disposable[];
  visible = false;

  constructor(
    private readonly set: StoreSet,
    private readonly view: HunkView,
  ) {
    this.item.name = 'Claude Reviewer position';
    this.item.command = 'claudeReview.nextHunk';
    this.item.tooltip = 'Next change';
    this.subs = [
      set.onDidChange(() => this.update()),
      vscode.window.onDidChangeActiveTextEditor(() => this.update()),
      vscode.window.onDidChangeTextEditorSelection(() => this.update()),
    ];
    this.update();
  }

  get text(): string {
    return this.item.text;
  }

  get command(): string {
    return String(this.item.command);
  }

  update(): void {
    const files = this.set.pending().filter((p) => p.file.hunks.length > 0);
    const total = files.reduce((n, p) => n + p.file.hunks.length, 0);
    if (this.set.running || total === 0) {
      this.item.text = '';
      this.item.hide();
      this.visible = false;
      return;
    }
    const active = this.view.activeRef();
    let index = 0;
    if (active) {
      const same = (p: PendingRef) => p.store === active.store && p.file.relPath === active.file.relPath;
      const at = files.findIndex(same);
      if (at >= 0) {
        const before = files.slice(0, at).reduce((n, p) => n + p.file.hunks.length, 0);
        const h = this.view.hunkAtCursor(active);
        const i = h ? active.file.hunks.findIndex((x) => x.id === h.id) : active.file.hunks.length - 1; // nothing at/below: the last one
        index = before + Math.max(i, 0);
      }
    }
    this.item.text = `Claude ${index + 1}/${total}`;
    this.item.show();
    this.visible = true;
  }

  dispose(): void {
    for (const s of this.subs) s.dispose();
    this.item.dispose();
  }
}
