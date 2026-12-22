import type * as vscode from 'vscode';
import type { StoreSet } from './stores';

export const HISTORY_SCHEME = 'claude-review-history';

/** Read-only documents for Show changes: a file before or after a prompt. */
export class CheckpointProvider implements vscode.TextDocumentContentProvider {
  constructor(private readonly set: StoreSet) {}

  provideTextDocumentContent(_uri: vscode.Uri): string {
    void this.set;
    return ''; // filled by the commands part of 0.7.0
  }
}
