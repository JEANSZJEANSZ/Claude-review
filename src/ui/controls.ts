import * as vscode from 'vscode';

/**
 * Which per-hunk controls a document gets: Undo / Keep pills with a click bar (default), or the Accept / Reject
 * CodeLens. The legacy value `chips` means pills.
 */
export function controlsMode(doc: vscode.TextDocument): 'pills' | 'codelens' {
  return vscode.workspace.getConfiguration('claudeReview', doc.uri).get<string>('controls') === 'codelens' ? 'codelens' : 'pills';
}

/** Fires when a change to settings can switch a document between pills and lenses. */
export function onControlsConfigChange(fn: () => void): vscode.Disposable {
  return vscode.workspace.onDidChangeConfiguration((e) => {
    if (e.affectsConfiguration('claudeReview.controls')) fn();
  });
}
