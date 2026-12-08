import * as vscode from 'vscode';
import type { FileStatus } from '../shared/types';
import type { StoreSet } from './stores';

const STYLE: Record<FileStatus, { badge: string; color: string }> = {
  added: { badge: 'A', color: 'gitDecoration.addedResourceForeground' },
  modified: { badge: 'M', color: 'gitDecoration.modifiedResourceForeground' },
  deleted: { badge: 'D', color: 'gitDecoration.deletedResourceForeground' },
};

/** A/M/D badges on pending files, in the Changes view and the Explorer alike. */
export class ReviewDecorationProvider implements vscode.FileDecorationProvider, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<vscode.Uri[]>();
  readonly onDidChangeFileDecorations = this.emitter.event;
  private shown: vscode.Uri[] = [];
  private readonly sub: vscode.Disposable;

  constructor(private readonly set: StoreSet) {
    this.sub = set.onDidChange(() => {
      // Re-query both the old and the new pending files.
      const now = set.pending().map((p) => vscode.Uri.file(p.file.absPath));
      const changed = [...this.shown, ...now];
      this.shown = now;
      if (changed.length > 0) this.emitter.fire(changed);
    });
  }

  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    const ref = this.set.find(uri);
    if (!ref) return undefined;
    const s = STYLE[ref.file.status];
    const deco = new vscode.FileDecoration(s.badge, `Claude: ${ref.file.status}`, new vscode.ThemeColor(s.color));
    return deco;
  }

  dispose(): void {
    this.sub.dispose();
    this.emitter.dispose();
  }
}
