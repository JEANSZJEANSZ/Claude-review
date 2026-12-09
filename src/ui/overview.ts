import * as crypto from 'node:crypto';
import * as vscode from 'vscode';
import type { StoreSet } from './stores';
import { buildOverviewModel, renderOverviewHtml, renderOverviewParts, type OverviewKeys } from './overviewModel';

const CLOSE_DELAY_MS = 1500;

const COMMANDS = new Map<string, string>([
  ['accept', 'claudeReview.acceptFile'],
  ['reject', 'claudeReview.rejectFile'],
  ['acceptAll', 'claudeReview.acceptAll'],
  ['rejectAll', 'claudeReview.rejectAll'],
]);

const HUNK_COMMANDS = new Map<string, string>([
  ['keepHunk', 'claudeReview.acceptHunk'],
  ['undoHunk', 'claudeReview.rejectHunk'],
]);

/**
 * The `Claude Review` editor tab: every pending change as a diff with Undo / Keep buttons, file actions and a
 * floating Undo All / Keep All bar. A view over the stores, no state of its own.
 */
export class OverviewPanel implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined;
  private closeTimer: NodeJS.Timeout | undefined;
  private lastHtml = '';
  private fullHtml: string | undefined;
  private hadFiles = false;
  private readonly sub: vscode.Disposable;

  constructor(
    private readonly set: StoreSet,
    private readonly keys?: OverviewKeys,
  ) {
    this.sub = set.onDidChange(() => this.refresh());
  }

  /** Current HTML of the open tab (test hook); undefined when closed. */
  get html(): string | undefined {
    return this.panel ? this.fullHtml : undefined;
  }

  get isOpen(): boolean {
    return this.panel !== undefined;
  }

  /**
   * Open the tab, or reveal and refresh it when already open. `background` (auto-open on Stop) opens it beside
   * the user's editor without taking focus; otherwise it opens in the active group with focus.
   */
  show(background = false): void {
    if (this.panel) {
      this.panel.reveal(undefined, background);
    } else {
      const panel = vscode.window.createWebviewPanel(
        'claudeReview.overview',
        'Claude Review',
        { viewColumn: background ? vscode.ViewColumn.Beside : vscode.ViewColumn.Active, preserveFocus: background },
        { enableScripts: true, retainContextWhenHidden: true },
      );
      this.panel = panel;
      this.lastHtml = '';
      this.fullHtml = undefined;
      this.hadFiles = false;
      panel.webview.onDidReceiveMessage((m) => this.handle(m));
      panel.onDidDispose(() => {
        this.clearTimer();
        this.panel = undefined;
      });
    }
    this.refresh();
  }

  /** Handle a webview message (also the test entry point). */
  handle(msg: unknown): void {
    const m = msg as { type?: unknown; folderKey?: unknown; relPath?: unknown; hunkId?: unknown } | undefined;
    if (!m || typeof m.type !== 'string') return;
    const hunkCommand = HUNK_COMMANDS.get(m.type);
    if (hunkCommand) {
      if (typeof m.folderKey !== 'string' || typeof m.relPath !== 'string' || typeof m.hunkId !== 'string') return;
      void vscode.commands.executeCommand(hunkCommand, m.relPath, m.hunkId, m.folderKey);
      return;
    }
    const command = m.type === 'open' ? 'claudeReview.openFile' : COMMANDS.get(m.type);
    if (!command) return;
    if (m.type === 'acceptAll' || m.type === 'rejectAll') {
      void vscode.commands.executeCommand(command);
      return;
    }
    if (typeof m.folderKey !== 'string' || typeof m.relPath !== 'string') return;
    const arg = { relPath: m.relPath, folderKey: m.folderKey };
    if (m.type === 'open') void vscode.commands.executeCommand(command, { ...arg, viewColumn: this.diffColumn() });
    else void vscode.commands.executeCommand(command, arg);
  }

  /** Group for the inline diff: the first visible group other than the overview's, else a new one beside. */
  private diffColumn(): vscode.ViewColumn {
    const mine = this.panel?.viewColumn;
    const other = vscode.window.tabGroups.all.find((g) => g.viewColumn !== mine);
    return other?.viewColumn ?? vscode.ViewColumn.Beside;
  }

  dispose(): void {
    this.sub.dispose();
    this.clearTimer();
    const p = this.panel;
    this.panel = undefined;
    p?.dispose();
  }

  private refresh(): void {
    const panel = this.panel;
    if (!panel) return;
    const model = buildOverviewModel(
      this.set.running,
      this.set.pending().map((p) => ({
        folderKey: p.folder.uri.toString(),
        folderName: p.folder.name,
        file: p.file,
        baseText: p.store.baselineText(p.file.relPath),
      })),
    );
    const parts = renderOverviewParts(model, this.keys);
    const key = JSON.stringify(parts);
    if (key !== this.lastHtml) {
      const nonce = crypto.randomBytes(16).toString('base64');
      this.fullHtml = renderOverviewHtml(model, nonce, panel.webview.cspSource, this.keys);
      // First render sets the page; later ones patch it in place so scroll and the current change survive.
      if (!this.lastHtml) panel.webview.html = this.fullHtml;
      else void panel.webview.postMessage({ type: 'render', ...parts });
      this.lastHtml = key;
    }
    if (model.fileCount > 0) {
      this.hadFiles = true;
      this.clearTimer();
    } else if (this.hadFiles && !this.closeTimer) {
      this.closeTimer = setTimeout(() => {
        this.closeTimer = undefined;
        this.panel?.dispose();
      }, CLOSE_DELAY_MS);
    }
  }

  private clearTimer(): void {
    if (this.closeTimer) clearTimeout(this.closeTimer);
    this.closeTimer = undefined;
  }
}

/** Open the overview when Claude finishes a turn (running true -> false) with pending files. */
export function watchStop(set: StoreSet, panel: OverviewPanel): vscode.Disposable {
  let wasRunning = set.running;
  return set.onDidChange(() => {
    const running = set.running;
    const stopped = wasRunning && !running;
    wasRunning = running;
    if (!stopped || set.pending().length === 0) return;
    if (!vscode.workspace.getConfiguration('claudeReview').get<boolean>('openOverviewOnStop', true)) return;
    panel.show(true); // pop up visibly, but never take keyboard focus from what the user is doing
  });
}
