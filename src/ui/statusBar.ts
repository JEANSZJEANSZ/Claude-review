import * as vscode from 'vscode';
import { plural } from '../shared/plural';
import type { StoreSet } from './stores';

/** Left status bar entry: pending counts, a spinner while Claude edits, hidden otherwise. */
export class ReviewStatusBar implements vscode.Disposable {
  private readonly item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  private readonly sub: vscode.Disposable;
  /** Whether the item is currently shown (StatusBarItem exposes no getter). */
  visible = false;
  private stale = false;
  private notices: string[] = [];

  constructor(private readonly set: StoreSet) {
    this.item.name = 'Claude Reviewer';
    this.item.command = 'claudeReview.openOverview';
    this.sub = set.onDidChange(() => this.update());
    this.update();
  }

  get text(): string {
    return this.item.text;
  }

  get command(): string {
    return String(this.item.command);
  }

  /** Stale lock (Claude crashed mid-turn): the click offers Unlock instead of opening the overview. */
  setStale(stale: boolean): void {
    this.stale = stale;
    this.update();
  }

  /** This turn's notices about possibly missed shell changes, listed at the end of the tooltip. */
  setNotices(lines: string[]): void {
    this.notices = lines;
    this.update();
  }

  update(): void {
    const pending = this.set.shown();
    this.item.command = this.stale && this.set.running ? 'claudeReview.unlock' : 'claudeReview.openOverview';
    if (this.stale && this.set.running) {
      this.item.text = 'Claude Reviewer: locked (stale)';
      this.item.tooltip = 'Claude has been running for over 30 minutes with no activity. Click to unlock.';
    } else if (this.set.running) {
      this.item.text = '$(sync~spin) Claude editing…';
      this.item.tooltip = 'Claude is editing files; review is locked until it finishes.';
    } else if (pending.length > 0) {
      // A file without line hunks (binary, empty added file) still counts as one change.
      // Binary files are grouped away in the views and not counted; they only show when nothing else is pending.
      const counted = pending.filter((p) => p.file.kind !== 'binary');
      const hunks = counted.reduce((n, p) => n + (p.file.hunks.length || 1), 0);
      this.item.text =
        counted.length > 0
          ? `$(diff) Claude Reviewer: ${plural(counted.length, 'file')}, ${plural(hunks, 'change')}`
          : `$(diff) Claude Reviewer: ${plural(pending.length, 'binary file')}`;
      this.item.tooltip = 'Show Claude changes';
    } else {
      this.item.text = '';
      this.item.hide();
      this.visible = false;
      return;
    }
    if (this.notices.length > 0) this.item.tooltip = `${String(this.item.tooltip)}\n\nMay have missed shell changes this turn:\n${this.notices.map((n) => `- ${n}`).join('\n')}`;
    this.item.show();
    this.visible = true;
  }

  dispose(): void {
    this.sub.dispose();
    this.item.dispose();
  }
}
