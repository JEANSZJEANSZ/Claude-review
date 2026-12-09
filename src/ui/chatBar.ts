import * as crypto from 'node:crypto';
import * as vscode from 'vscode';
import { buildChatBarModel, renderChatBarBody, renderChatBarHtml, type ChatBarModel } from './chatBarModel';
import type { StoreSet } from './stores';

/** View ids, one per Claude Code sidebar container (secondary sidebar, or the activity bar fallback). */
export const CHAT_BAR_VIEWS = ['claudeReview.chatBar', 'claudeReview.chatBarPrimary'] as const;

const FILE_COMMANDS = new Map<string, string>([
  ['accept', 'claudeReview.acceptFile'],
  ['reject', 'claudeReview.rejectFile'],
  ['open', 'claudeReview.openFile'],
]);
const ALL_COMMANDS = new Map<string, string>([
  ['acceptAll', 'claudeReview.acceptAll'],
  ['rejectAll', 'claudeReview.rejectAll'],
  ['review', 'claudeReview.openOverview'],
]);

/**
 * "N Files · Undo All · Keep All · Review" plus the changed files, as a small view inside Claude Code's own
 * sidebar, next to the chat. Shown only while changes are pending (`when: claudeReview.hasPending`).
 */
export class ChatBarProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  private readonly views = new Set<vscode.WebviewView>();
  private readonly subs: vscode.Disposable[];

  constructor(private readonly set: StoreSet) {
    this.subs = [set.onDidChange(() => this.refresh())];
  }

  model(): ChatBarModel {
    return buildChatBarModel(
      this.set.running,
      this.set.pending().map((p) => ({ folderKey: p.folder.uri.toString(), file: p.file })),
    );
  }

  /** Body HTML currently shown (test hook). */
  body(): string {
    return renderChatBarBody(this.model());
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    view.webview.options = { enableScripts: true };
    this.views.add(view);
    view.onDidDispose(() => this.views.delete(view));
    view.webview.onDidReceiveMessage((m) => this.handle(m));
    const nonce = crypto.randomBytes(16).toString('base64');
    view.webview.html = renderChatBarHtml(this.model(), nonce, view.webview.cspSource);
  }

  handle(msg: unknown): void {
    const m = msg as { type?: unknown; folderKey?: unknown; relPath?: unknown } | undefined;
    if (!m || typeof m.type !== 'string') return;
    const all = ALL_COMMANDS.get(m.type);
    if (all) {
      void vscode.commands.executeCommand(all);
      return;
    }
    const cmd = FILE_COMMANDS.get(m.type);
    if (!cmd || typeof m.folderKey !== 'string' || typeof m.relPath !== 'string') return;
    void vscode.commands.executeCommand(cmd, { relPath: m.relPath, folderKey: m.folderKey });
  }

  private refresh(): void {
    if (this.views.size === 0) return;
    const body = this.body();
    for (const v of this.views) void v.webview.postMessage({ type: 'render', body });
  }

  dispose(): void {
    for (const s of this.subs) s.dispose();
  }
}
