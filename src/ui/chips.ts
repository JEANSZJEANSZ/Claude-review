import * as vscode from 'vscode';
import { hunkArgs } from './codeLens';
import { controlsMode, onControlsConfigChange } from './controls';
import type { HunkView } from './hunkView';
import { keyFor } from './keyLabel';
import type { PendingRef, StoreSet } from './stores';

interface Binding {
  command: string;
  key: string;
  mac?: string;
}

/** Undo / Keep chips at the end of each hunk (inlay hints with clickable label parts). */
export class ChipHints implements vscode.InlayHintsProvider, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeInlayHints = this.emitter.event;
  private readonly subs: vscode.Disposable[];
  private signature = '';

  constructor(
    private readonly set: StoreSet,
    private readonly bindings: ReadonlyArray<Binding>,
    private readonly mac = process.platform === 'darwin',
  ) {
    this.subs = [
      // Only when hunk positions or the running state change: typing elsewhere must not re-render the chips.
      set.onDidChange(() => {
        const sig = this.computeSignature();
        if (sig === this.signature) return;
        this.signature = sig;
        this.emitter.fire();
      }),
      onControlsConfigChange(() => this.emitter.fire()),
    ];
    this.signature = this.computeSignature();
  }

  private computeSignature(): string {
    return JSON.stringify([
      this.set.running,
      this.set.pending().map((p) => [p.folder.uri.toString(), p.file.relPath, p.file.status, p.file.hunks.map((h) => [h.id, h.curStart, h.curLines.length])]),
    ]);
  }

  provideInlayHints(doc: vscode.TextDocument): vscode.InlayHint[] {
    const ref = this.set.find(doc.uri);
    if (!ref || doc.uri.scheme !== 'file' || ref.store.running || ref.file.isBinary || ref.file.status === 'deleted') return [];
    if (controlsMode(doc) !== 'chips') return [];
    const undoKey = keyFor(this.bindings, 'claudeReview.rejectHunk', this.mac);
    const keepKey = keyFor(this.bindings, 'claudeReview.acceptHunk', this.mac);
    const label = (verb: string, key: string) => (key ? `${verb} ${key}` : verb);
    return ref.file.hunks.map((h) => {
      const line = h.curLines.length > 0 ? h.curStart + h.curLines.length - 1 : h.curStart;
      const at = Math.max(0, Math.min(line, doc.lineCount - 1));
      const args = hunkArgs(ref, h);
      const part = (value: string, command: string, tooltip: string): vscode.InlayHintLabelPart => {
        const p = new vscode.InlayHintLabelPart(value);
        p.tooltip = tooltip;
        p.command = { title: value, command, arguments: args };
        return p;
      };
      const hint = new vscode.InlayHint(new vscode.Position(at, doc.lineAt(at).text.length), [
        part(label('Undo', undoKey), 'claudeReview.rejectHunk', 'Reject this change'),
        new vscode.InlayHintLabelPart(' '),
        part(label('Keep', keepKey), 'claudeReview.acceptHunk', 'Accept this change'),
      ]);
      hint.paddingLeft = true;
      return hint;
    });
  }

  dispose(): void {
    for (const s of this.subs) s.dispose();
    this.emitter.dispose();
  }
}

/** `Claude i/N` status item: the change at/below the cursor among all pending changes. Click = next change. */
export class PositionStatus implements vscode.Disposable {
  private readonly item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 99);
  private readonly subs: vscode.Disposable[];
  visible = false;

  constructor(
    private readonly set: StoreSet,
    private readonly view: HunkView,
  ) {
    this.item.name = 'Claude Review position';
    this.item.command = 'claudeReview.nextHunk';
    this.item.tooltip = 'Next change';
    this.subs = [
      set.onDidChange(() => this.update()),
      vscode.window.onDidChangeActiveTextEditor(() => this.update()),
      vscode.window.onDidChangeTextEditorSelection(() => this.update()),
    ];
    this.update();
  }

  get text(): string {
    return this.item.text;
  }

  get command(): string {
    return String(this.item.command);
  }

  update(): void {
    const files = this.set.pending().filter((p) => p.file.hunks.length > 0);
    const total = files.reduce((n, p) => n + p.file.hunks.length, 0);
    if (this.set.running || total === 0) {
      this.item.text = '';
      this.item.hide();
      this.visible = false;
      return;
    }
    const active = this.view.activeRef();
    let index = 0;
    if (active) {
      const same = (p: PendingRef) => p.store === active.store && p.file.relPath === active.file.relPath;
      const at = files.findIndex(same);
      if (at >= 0) {
        const before = files.slice(0, at).reduce((n, p) => n + p.file.hunks.length, 0);
        const h = this.view.hunkAtCursor(active);
        const i = h ? active.file.hunks.findIndex((x) => x.id === h.id) : 0;
        index = before + Math.max(i, 0);
      }
    }
    this.item.text = `Claude ${index + 1}/${total}`;
    this.item.show();
    this.visible = true;
  }

  dispose(): void {
    for (const s of this.subs) s.dispose();
    this.item.dispose();
  }
}
