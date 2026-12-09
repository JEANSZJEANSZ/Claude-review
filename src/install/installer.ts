import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { allCommands, hasCurrentMatcher, isEnabled, mergeHooks, parseSettings, removeHooks, SettingsParseError } from './settings';

const SCHEME = 'claude-review-settings';
const isWin = process.platform === 'win32';

class PreviewProvider implements vscode.TextDocumentContentProvider {
  private docs = new Map<string, string>();
  set(uri: vscode.Uri, text: string): void {
    this.docs.set(uri.toString(), text);
  }
  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.docs.get(uri.toString()) ?? '';
  }
}

function settingsFile(folder: vscode.WorkspaceFolder): string {
  return path.join(folder.uri.fsPath, '.claude', 'settings.local.json');
}

function norm(p: string): string {
  const s = p.replace(/\\/g, '/');
  return isWin ? s.toLowerCase() : s;
}

function readText(file: string): string | undefined {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
}

function serialize(obj: object): string {
  return JSON.stringify(obj, null, 2) + '\n';
}

function writeSettings(file: string, obj: object): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, serialize(obj), 'utf8');
}

async function pickFolder(): Promise<vscode.WorkspaceFolder | undefined> {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    void vscode.window.showErrorMessage('Claude Review: open a workspace folder first.');
    return undefined;
  }
  if (folders.length === 1) return folders[0];
  return vscode.window.showWorkspaceFolderPick({ placeHolder: 'Select the workspace folder' });
}

export function registerInstaller(ctx: vscode.ExtensionContext, out: vscode.OutputChannel): void {
  const hookJs = path.join(ctx.extensionPath, 'dist', 'hook.js');
  const provider = new PreviewProvider();
  let seq = 0;
  ctx.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider(SCHEME, provider));

  const enable = async (): Promise<void> => {
    try {
      const folder = await pickFolder();
      if (!folder) return;
      const file = settingsFile(folder);
      const oldText = readText(file);
      const current = parseSettings(oldText ?? '');
      const newText = serialize(mergeHooks(current, hookJs));

      const id = ++seq;
      const right = vscode.Uri.from({ scheme: SCHEME, path: `/proposed-${id}/settings.local.json` });
      provider.set(right, newText);
      let left: vscode.Uri;
      if (oldText === undefined) {
        left = vscode.Uri.from({ scheme: SCHEME, path: `/empty-${id}/settings.local.json` });
        provider.set(left, '');
      } else {
        left = vscode.Uri.file(file);
      }
      await vscode.commands.executeCommand('vscode.diff', left, right, 'Claude Review: settings.local.json (current vs proposed)');
      const answer = await vscode.window.showInformationMessage('Write these hook entries?', { modal: true }, 'Write');
      if (answer !== 'Write') return;
      if (readText(file) !== oldText) {
        void vscode.window.showErrorMessage('Claude Review: settings.local.json changed while previewing; run Enable again.');
        return;
      }
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, newText, 'utf8');
      void vscode.window.showInformationMessage('Claude Review enabled for this workspace.');
    } catch (e) {
      reportError(e, out);
    }
  };

  const disable = async (): Promise<void> => {
    try {
      const folder = await pickFolder();
      if (!folder) return;
      const file = settingsFile(folder);
      const text = readText(file);
      if (text === undefined) {
        void vscode.window.showInformationMessage('Claude Review: no settings file here; nothing to disable.');
        return;
      }
      const parsed = parseSettings(text);
      if (!isEnabled(parsed)) {
        void vscode.window.showInformationMessage('Claude Review hooks are not enabled in this workspace.');
        return;
      }
      writeSettings(file, removeHooks(parsed));
      void vscode.window.showInformationMessage('Claude Review disabled for this workspace.');
    } catch (e) {
      reportError(e, out);
    }
  };

  ctx.subscriptions.push(
    vscode.commands.registerCommand('claudeReview.enable', enable),
    vscode.commands.registerCommand('claudeReview.disable', disable),
  );

  refreshStalePaths(ctx.extensionPath, hookJs, out);
}

function reportError(e: unknown, out: vscode.OutputChannel): void {
  const msg = e instanceof Error ? e.message : String(e);
  out.appendLine(`error: ${msg}`);
  void vscode.window.showErrorMessage(
    e instanceof SettingsParseError ? `Claude Review: ${msg}. Nothing was written.` : `Claude Review: ${msg}`,
  );
}

/** After an extension upgrade the install path changes; silently re-point enabled workspaces. */
function refreshStalePaths(extensionPath: string, hookJs: string, out: vscode.OutputChannel): void {
  try {
    const want = norm(extensionPath);
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      try {
        const file = settingsFile(folder);
        const text = readText(file);
        if (text === undefined) continue;
        const settings = parseSettings(text);
        if (!isEnabled(settings)) continue;
        if (allCommands(settings).every((c) => norm(c).includes(want)) && hasCurrentMatcher(settings)) continue;
        writeSettings(file, mergeHooks(settings, hookJs));
        out.appendLine(`refreshed stale hook path/matcher in ${file}`);
      } catch (e) {
        out.appendLine(`refresh failed for ${folder.uri.fsPath}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  } catch (e) {
    out.appendLine(`refresh failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}
