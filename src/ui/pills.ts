import * as vscode from 'vscode';
import type { Hunk } from '../shared/types';
import { contentLines, hunkArgs } from './codeLens';
import { controlsMode, onControlsConfigChange } from './controls';
import { keyFor } from './keyLabel';
import type { PendingRef, StoreSet } from './stores';

interface Binding {
  command: string;
  key: string;
  mac?: string;
}

/** Line that carries a hunk's controls: its last line, or for a pure deletion the line below (clamped to real content). */
export function controlLine(doc: vscode.TextDocument, h: Hunk): number {
  const last = h.curLines.length > 0 ? h.curStart + h.curLines.length - 1 : h.curStart;
  return Math.max(0, Math.min(last, contentLines(doc) - 1, doc.lineCount - 1));
}

/** One rendered pill pair, as exposed to tests. */
export interface PillInfo {
  line: number;
  undo: string;
  keep: string;
}

/** One click-bar thread, as exposed to tests. */
export interface BarInfo {
  line: number;
  label: string;
  thread: vscode.CommentThread;
}

const THREAD_CONTEXT = 'claudeHunk';
const PILL_CSS = 'none; border-radius: 4px; padding: 0 6px; font-size: 90%;';

/**
 * Cursor-style per-change controls in the review editor.
 * - Pills: `Undo <key>` / `Keep <key>` drawn at the end of each change (decorations; visual only, they show the keys).
 * - Click bar (opt-in, `pillsAndBar`): a comment thread under each change whose title bar has real Undo / Keep buttons.
 */
export class KeepUndoControls implements vscode.Disposable {
  private readonly type: vscode.TextEditorDecorationType;
  private readonly controller: vscode.CommentController;
  private readonly bars = new Map<string, { thread: vscode.CommentThread; ref: PendingRef; hunkId: string }>();
  private readonly owners = new WeakMap<vscode.CommentThread, { ref: PendingRef; hunkId: string }>();
  private readonly pills = new Map<string, PillInfo[]>();
  private readonly subs: vscode.Disposable[];

  constructor(
    private readonly set: StoreSet,
    private readonly bindings: ReadonlyArray<Binding>,
    private readonly mac = process.platform === 'darwin',
  ) {
    this.type = vscode.window.createTextEditorDecorationType({
      before: {
        margin: '0 6px 0 16px',
        color: new vscode.ThemeColor('claudeReview.undoForeground'),
        backgroundColor: new vscode.ThemeColor('claudeReview.undoBackground'),
        border: '1px solid',
        borderColor: new vscode.ThemeColor('claudeReview.undoBorder'),
        textDecoration: PILL_CSS,
      },
      after: {
        color: new vscode.ThemeColor('claudeReview.keepForeground'),
        backgroundColor: new vscode.ThemeColor('claudeReview.keepBackground'),
        border: '1px solid',
        borderColor: new vscode.ThemeColor('claudeReview.keepBackground'),
        fontWeight: '600',
        textDecoration: PILL_CSS,
      },
      rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
    });
    this.controller = vscode.comments.createCommentController('claudeReview', 'Claude Review');
    this.subs = [
      set.onDidChange(() => this.sync()),
      vscode.window.onDidChangeVisibleTextEditors(() => this.sync()),
      onControlsConfigChange(() => this.sync()),
      vscode.commands.registerCommand('claudeReview.keepThread', (t: vscode.CommentThread) => this.resolve(t, 'claudeReview.acceptHunk')),
      vscode.commands.registerCommand('claudeReview.undoThread', (t: vscode.CommentThread) => this.resolve(t, 'claudeReview.rejectHunk')),
    ];
    this.sync();
  }

  /** Test-only: pills currently drawn for a document. */
  pillsFor(uri: vscode.Uri): PillInfo[] {
    return this.pills.get(uri.toString()) ?? [];
  }

  /** Test-only: click-bar threads for a document, by line. */
  barsFor(uri: vscode.Uri): BarInfo[] {
    const key = uri.toString();
    return [...this.bars.entries()]
      .filter(([k]) => k.startsWith(`${key}|`))
      .map(([, b]) => ({ line: b.thread.range?.start.line ?? -1, label: String(b.thread.label ?? ''), thread: b.thread }))
      .sort((x, y) => x.line - y.line);
  }

  private async resolve(thread: vscode.CommentThread | undefined, command: string): Promise<void> {
    const owner = thread && this.owners.get(thread);
    if (!owner) return;
    const h = owner.ref.file.hunks.find((x) => x.id === owner.hunkId);
    if (!h) return;
    // Focus the review editor first so the resolve counts as "from the review editor" (auto-advance).
    const editor = vscode.window.visibleTextEditors.find((e) => e.document.uri.toString() === thread!.uri.toString());
    if (editor) await vscode.window.showTextDocument(editor.document, { viewColumn: editor.viewColumn, preserveFocus: false });
    await vscode.commands.executeCommand(command, ...hunkArgs(owner.ref, h));
  }

  private label(verb: string, command: string): string {
    const key = keyFor(this.bindings, command, this.mac);
    return key ? `${verb} ${key}` : verb;
  }

  /** The pending file behind a review editor, when it should get controls. */
  private refFor(doc: vscode.TextDocument): PendingRef | undefined {
    if (doc.uri.scheme !== 'file') return undefined;
    const ref = this.set.find(doc.uri);
    if (!ref || ref.store.running || ref.file.isBinary || ref.file.status === 'deleted' || ref.file.hunks.length === 0) return undefined;
    return controlsMode(doc) === 'codelens' ? undefined : ref;
  }

  private sync(): void {
    const undo = this.label('Undo', 'claudeReview.rejectHunk');
    const keep = this.label('Keep', 'claudeReview.acceptHunk');
    this.pills.clear();
    const wanted = new Set<string>();
    const seen = new Set<string>();
    for (const editor of vscode.window.visibleTextEditors) {
      const doc = editor.document;
      const ref = this.refFor(doc);
      if (!ref) {
        editor.setDecorations(this.type, []);
        continue;
      }
      const uriKey = doc.uri.toString();
      const lines = ref.file.hunks.map((h) => controlLine(doc, h));
      const opts = lines.map((line): vscode.DecorationOptions => {
        const end = doc.lineAt(line).range.end;
        return {
          range: new vscode.Range(end, end),
          renderOptions: { before: { contentText: undo }, after: { contentText: keep } },
        };
      });
      editor.setDecorations(this.type, opts);
      this.pills.set(uriKey, lines.map((line) => ({ line, undo, keep })));
      if (controlsMode(doc) !== 'pillsAndBar' || seen.has(uriKey)) continue; // bars are opt-in; one set per document
      seen.add(uriKey);
      ref.file.hunks.forEach((h, i) => {
        const key = `${uriKey}|${h.id}`;
        wanted.add(key);
        const range = new vscode.Range(lines[i], 0, lines[i], 0);
        const label = `Claude change ${i + 1}/${ref.file.hunks.length}`;
        const have = this.bars.get(key);
        if (have) {
          if (!have.thread.range?.isEqual(range)) have.thread.range = range;
          if (have.thread.label !== label) have.thread.label = label;
          have.ref = ref;
          this.owners.set(have.thread, { ref, hunkId: h.id });
          return;
        }
        const thread = this.controller.createCommentThread(doc.uri, range, []);
        thread.canReply = false;
        thread.contextValue = THREAD_CONTEXT;
        thread.label = label;
        thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
        this.bars.set(key, { thread, ref, hunkId: h.id });
        this.owners.set(thread, { ref, hunkId: h.id });
      });
    }
    for (const [key, bar] of this.bars) {
      if (wanted.has(key)) continue;
      bar.thread.dispose();
      this.bars.delete(key);
    }
  }

  dispose(): void {
    for (const s of this.subs) s.dispose();
    for (const bar of this.bars.values()) bar.thread.dispose();
    this.bars.clear();
    this.controller.dispose();
    this.type.dispose();
  }
}
