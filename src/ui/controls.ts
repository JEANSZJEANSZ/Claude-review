import * as vscode from 'vscode';

/**
 * Which per-hunk controls the review editor gets: Undo / Keep pills (default), pills plus a click bar with real
 * buttons, or the Accept / Reject CodeLens. Unknown values (e.g. the legacy `chips`) mean pills.
 */
export function controlsMode(doc: vscode.TextDocument): 'pills' | 'pillsAndBar' | 'codelens' {
  const v = vscode.workspace.getConfiguration('claudeReview', doc.uri).get<string>('controls');
  return v === 'codelens' || v === 'pillsAndBar' ? v : 'pills';
}

/** Fires when a change to settings can switch a document between pills and lenses. */
export function onControlsConfigChange(fn: () => void): vscode.Disposable {
  return vscode.workspace.onDidChangeConfiguration((e) => {
    if (e.affectsConfiguration('claudeReview.controls')) fn();
  });
}
