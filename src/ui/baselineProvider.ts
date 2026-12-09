import * as vscode from 'vscode';
import { projectId } from '../shared/paths';
import type { StoreSet } from './stores';

export const BASELINE_SCHEME = 'claude-review';

/** `claude-review:/<relPath>?<projectId>` — the saved original of a pending file. */
export function baselineUri(folder: vscode.WorkspaceFolder, relPath: string): vscode.Uri {
  return vscode.Uri.from({ scheme: BASELINE_SCHEME, path: `/${relPath}`, query: projectId(folder.uri.fsPath) });
}

/** Same path as the baseline but served empty: the right side of a deleted file's diff. */
export function emptyUri(folder: vscode.WorkspaceFolder, relPath: string): vscode.Uri {
  return baselineUri(folder, relPath).with({ fragment: EMPTY_FRAGMENT });
}

export const EMPTY_FRAGMENT = 'empty';

export class BaselineContentProvider implements vscode.TextDocumentContentProvider, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.emitter.event;
  private readonly sub: vscode.Disposable;

  constructor(private readonly set: StoreSet) {
    this.sub = set.onDidChange(() => {
      for (const d of vscode.workspace.textDocuments) {
        if (d.uri.scheme === BASELINE_SCHEME) this.emitter.fire(d.uri);
      }
    });
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    if (uri.fragment === EMPTY_FRAGMENT) return '';
    const relPath = uri.path.replace(/^\//, '');
    const folder = this.set.folders().find((f) => projectId(f.uri.fsPath) === uri.query);
    const store = folder && this.set.storeFor(folder);
    return store?.baselineText(relPath) ?? '';
  }

  dispose(): void {
    this.sub.dispose();
    this.emitter.dispose();
  }
}
