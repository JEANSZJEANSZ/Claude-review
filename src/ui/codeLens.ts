import * as vscode from 'vscode';
import type { Hunk } from '../shared/types';
import { EMPTY_FRAGMENT } from './baselineProvider';
import { controlsMode, onControlsConfigChange } from './controls';
import type { PendingRef, StoreSet } from './stores';

/** Number of real lines in a document (a trailing newline does not start another line). */
export function contentLines(doc: vscode.TextDocument): number {
  return doc.lineAt(doc.lineCount - 1).text === '' ? doc.lineCount - 1 : doc.lineCount;
}

/** First line of a hunk in the document (the line below it for a pure deletion), clamped. */
export function hunkStartLine(doc: vscode.TextDocument, h: Hunk): number {
  return Math.min(h.curStart, doc.lineCount - 1);
}

/** Lens line: the first unchanged line below the hunk; the hunk's first line when it ends at EOF. */
export function hunkLensLine(doc: vscode.TextDocument, h: Hunk): number {
  const below = h.curStart + h.curLines.length;
  return below >= contentLines(doc) ? hunkStartLine(doc, h) : below;
}

/** Command-link / lens arguments identifying one hunk. */
export function hunkArgs(ref: PendingRef, h: Hunk): [string, string, string] {
  return [ref.file.relPath, h.id, ref.folder.uri.toString()];
}

/** Accept / Reject lenses per hunk (fallback for the Undo / Keep pills); Restore / Delete lenses on a deleted file's empty side. */
export class HunkCodeLensProvider implements vscode.CodeLensProvider, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.emitter.event;
  private readonly subs: vscode.Disposable[];

  constructor(private readonly set: StoreSet) {
    this.subs = [set.onDidChange(() => this.emitter.fire()), onControlsConfigChange(() => this.emitter.fire())];
  }

  provideCodeLenses(doc: vscode.TextDocument): vscode.CodeLens[] {
    const ref = this.set.find(doc.uri);
    if (!ref || ref.store.running || ref.file.isBinary) return [];
    if (doc.uri.scheme === 'claude-review') return doc.uri.fragment === EMPTY_FRAGMENT ? this.deletedLenses(ref, doc) : [];
    if (ref.file.status === 'deleted' || controlsMode(doc) !== 'codelens') return []; // pills are the default
    return ref.file.hunks.flatMap((h) => {
      const line = hunkLensLine(doc, h);
      const range = new vscode.Range(line, 0, line, 0);
      const args = hunkArgs(ref, h);
      return [
        new vscode.CodeLens(range, { title: '$(check) Accept', command: 'claudeReview.acceptHunk', arguments: args }),
        new vscode.CodeLens(range, { title: '$(close) Reject', command: 'claudeReview.rejectHunk', arguments: args }),
      ];
    });
  }

  private deletedLenses(ref: PendingRef, doc: vscode.TextDocument): vscode.CodeLens[] {
    if (ref.file.status !== 'deleted') return [];
    const range = new vscode.Range(0, 0, 0, 0);
    return [
      new vscode.CodeLens(range, { title: 'Restore (Reject)', command: 'claudeReview.rejectFile', arguments: [doc.uri] }),
      new vscode.CodeLens(range, { title: 'Delete (Accept)', command: 'claudeReview.acceptFile', arguments: [doc.uri] }),
    ];
  }

  dispose(): void {
    for (const s of this.subs) s.dispose();
    this.emitter.dispose();
  }
}

const HOVER_COMMANDS = ['claudeReview.acceptHunk', 'claudeReview.rejectHunk'];

/** Hover on a changed line with clickable Accept / Reject links. */
export class HunkHoverProvider implements vscode.HoverProvider {
  constructor(private readonly set: StoreSet) {}

  provideHover(doc: vscode.TextDocument, pos: vscode.Position): vscode.Hover | undefined {
    const ref = this.set.find(doc.uri);
    if (!ref || ref.store.running || ref.file.isBinary || ref.file.status === 'deleted') return undefined;
    const h = ref.file.hunks.find((x) => pos.line >= x.curStart && pos.line < x.curStart + x.curLines.length);
    if (!h) return undefined;
    const link = (label: string, command: string) =>
      `[${label}](command:${command}?${encodeURIComponent(JSON.stringify(hunkArgs(ref, h)))})`;
    const md = new vscode.MarkdownString(
      `${link('$(check) Accept', HOVER_COMMANDS[0])} &nbsp; ${link('$(close) Reject', HOVER_COMMANDS[1])}`,
    );
    md.supportThemeIcons = true;
    md.isTrusted = { enabledCommands: HOVER_COMMANDS };
    return new vscode.Hover(md);
  }
}
