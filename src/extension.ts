import * as vscode from 'vscode';
import { registerInstaller } from './install/installer';

export function activate(ctx: vscode.ExtensionContext): void {
  const out = vscode.window.createOutputChannel('Claude Review');
  ctx.subscriptions.push(out);
  try {
    registerInstaller(ctx, out);
  } catch (e) {
    out.appendLine(`activation error: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
  }
}

export function deactivate(): void {}
