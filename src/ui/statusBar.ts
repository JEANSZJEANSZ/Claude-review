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

  constructor(private readonly set: StoreSet) {
    this.item.name = 'Claude Review';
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

  update(): void {
    const pending = this.set.pending();
    this.item.command = this.stale && this.set.running ? 'claudeReview.unlock' : 'claudeReview.openOverview';
    if (this.stale && this.set.running) {
      this.item.text = 'Claude Review: locked (stale)';
      this.item.tooltip = 'Claude has been running for over 30 minutes with no activity. Click to unlock.';
    } else if (this.set.running) {
      this.item.text = '$(sync~spin) Claude editing…';
      this.item.tooltip = 'Claude is editing files; review is locked until it finishes.';
    } else if (pending.length > 0) {
      // A file without line hunks (binary, empty added file) still counts as one change.
      const hunks = pending.reduce((n, p) => n + (p.file.hunks.length || 1), 0);
      this.item.text = `$(diff) Claude Review: ${plural(pending.length, 'file')}, ${plural(hunks, 'change')}`;
      this.item.tooltip = 'Show Claude changes';
    } else {
      this.item.text = '';
      this.item.hide();
      this.visible = false;
      return;
    }
    this.item.show();
    this.visible = true;
  }

  dispose(): void {
    this.sub.dispose();
    this.item.dispose();
  }
}
