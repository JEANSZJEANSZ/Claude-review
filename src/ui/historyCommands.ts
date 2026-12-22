import type * as vscode from 'vscode';
import type { HistoryFeed } from './historyFeed';
import type { StoreSet } from './stores';

/** `claudeReview.restoreCheckpoint` and `claudeReview.showCheckpoint`. Both take a HistoryRef; without one they ask which prompt. */
export function registerHistoryCommands(_ctx: vscode.ExtensionContext, _stores: StoreSet, _feed: HistoryFeed, _out: vscode.OutputChannel): void {
  // filled by the commands part of 0.7.0
}
