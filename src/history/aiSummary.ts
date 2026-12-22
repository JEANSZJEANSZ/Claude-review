import type * as vscode from 'vscode';
import type { HistoryFeed } from '../ui/historyFeed';
import type { StoreSet } from '../ui/stores';

/** `claudeReview.history.aiSummary`: one sentence from Claude about what a finished prompt changed. Off by default. */
export function registerHistorySummary(_ctx: vscode.ExtensionContext, _stores: StoreSet, _feed: HistoryFeed, _out: vscode.OutputChannel): void {
  // filled by the storage and settings part of 0.7.0
}
