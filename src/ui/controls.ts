import * as vscode from 'vscode';

/**
 * Which per-hunk controls a document gets: Undo/Keep inlay chips, or the Accept/Reject CodeLens fallback.
 * Lenses are used when the user picked them, or when inlay hints are off for the document's language.
 */
export function controlsMode(doc: vscode.TextDocument): 'chips' | 'codelens' {
  if (vscode.workspace.getConfiguration('claudeReview', doc.uri).get<string>('controls') === 'codelens') return 'codelens';
  const hints = vscode.workspace.getConfiguration('editor', { uri: doc.uri, languageId: doc.languageId }).get<string>('inlayHints.enabled');
  return hints === 'off' || hints === 'offUnlessPressed' ? 'codelens' : 'chips';
}

/** Fires when a change to settings can switch a document between chips and lenses. */
export function onControlsConfigChange(fn: () => void): vscode.Disposable {
  return vscode.workspace.onDidChangeConfiguration((e) => {
    if (e.affectsConfiguration('claudeReview.controls') || e.affectsConfiguration('editor.inlayHints.enabled')) fn();
  });
}
