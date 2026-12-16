import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { retryTransient } from '../shared/retry';
import { allCommands, writeErrorHint, hasCurrentMatcher, isEnabled, mergeHooks, parseSettings, removeHooks, SettingsParseError } from './settings';

const SCHEME = 'claude-review-settings';
/** globalState key: settings files Enable created (and whether it created their `.claude` folder too). */
const CREATED_KEY = 'claudeReview.createdSettingsFiles';
type Created = Record<string, { dir: boolean }>;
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

/** Create the folder and write the file, retrying the brief locks Windows file watchers and antivirus take. */
function writeText(file: string, text: string): Promise<void> {
  return retryTransient(async () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, 'utf8');
  });
}

function writeSettings(file: string, obj: object): Promise<void> {
  return writeText(file, serialize(obj));
}

/** globalState key: folders (normalized paths) the user asked not to be offered Enable for. */
const NO_OFFER_KEY = 'claudeReview.noOfferFolders';

function folderEnabled(folder: vscode.WorkspaceFolder): boolean {
  try {
    const text = readText(settingsFile(folder));
    return text !== undefined && isEnabled(parseSettings(text));
  } catch {
    return false; // unreadable or malformed: not ours, so not "enabled"
  }
}

type Mode = 'enable' | 'disable';
type FolderItem = vscode.QuickPickItem & { folder: vscode.WorkspaceFolder };

/** One folder: no picker. Several: multi-pick. Enable pre-checks folders not yet enabled; Disable lists only enabled ones. */
async function pickFolders(mode: Mode): Promise<vscode.WorkspaceFolder[] | undefined> {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    void vscode.window.showErrorMessage('Claude Review: open a workspace folder first.');
    return undefined;
  }
  if (folders.length === 1) return [folders[0]];
  const items: FolderItem[] = [];
  for (const folder of folders) {
    const on = folderEnabled(folder);
    if (mode === 'disable') {
      if (on) items.push({ label: folder.name, description: folder.uri.fsPath, picked: true, folder });
    } else {
      items.push({
        label: folder.name,
        description: on ? `${folder.uri.fsPath} (already enabled)` : folder.uri.fsPath,
        picked: !on,
        folder,
      });
    }
  }
  if (items.length === 0) {
    void vscode.window.showInformationMessage('Claude Review hooks are not enabled in any workspace folder.');
    return undefined;
  }
  const picked = await vscode.window.showQuickPick(items, {
    canPickMany: true,
    placeHolder: mode === 'enable' ? 'Enable Claude Review in these folders' : 'Disable Claude Review in these folders',
  });
  if (!picked || picked.length === 0) return undefined;
  return picked.map((i) => i.folder);
}

/** Close the preview diff tabs Enable opened (right side uses our scheme); never touches other tabs. They hold the real settings file open. */
async function closePreviewTabs(): Promise<void> {
  try {
    const tabs = vscode.window.tabGroups.all
      .flatMap((g) => g.tabs)
      .filter((t) => t.input instanceof vscode.TabInputTextDiff && t.input.modified.scheme === SCHEME);
    if (tabs.length > 0) await vscode.window.tabGroups.close(tabs);
  } catch {
    // best effort
  }
}

const names = (folders: vscode.WorkspaceFolder[]): string => folders.map((f) => f.name).join(', ');
const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

interface Plan {
  folder: vscode.WorkspaceFolder;
  file: string;
  oldText: string | undefined;
  newText: string;
}

export function registerInstaller(ctx: vscode.ExtensionContext, out: vscode.OutputChannel): void {
  const hookJs = path.join(ctx.extensionPath, 'dist', 'hook.js');
  const provider = new PreviewProvider();
  let seq = 0;
  ctx.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider(SCHEME, provider));
  const created = (): Created => ({ ...ctx.globalState.get<Created>(CREATED_KEY, {}) });
  const setCreated = (file: string, entry: { dir: boolean } | undefined): Thenable<void> => {
    const all = created();
    if (entry) all[norm(file)] = entry;
    else delete all[norm(file)];
    return ctx.globalState.update(CREATED_KEY, all);
  };

  /** Preview, confirm once, then write each folder independently; failures are reported by folder name. */
  const enableFolders = async (folders: vscode.WorkspaceFolder[]): Promise<void> => {
    const failures: string[] = [];
    const plans: Plan[] = [];
    for (const folder of folders) {
      try {
        const file = settingsFile(folder);
        const oldText = readText(file);
        const newText = serialize(mergeHooks(parseSettings(oldText ?? ''), hookJs));
        plans.push({ folder, file, oldText, newText });
      } catch (e) {
        failures.push(`${folder.name}: ${errText(e)}`);
      }
    }
    const reportFailures = (): void => {
      if (failures.length === 0) return;
      for (const f of failures) out.appendLine(`error: ${f}`);
      void vscode.window.showErrorMessage(`Claude Review: not enabled in ${failures.join('; ')}. Nothing was written there.`);
    };
    if (plans.length === 0) return reportFailures();

    for (const { folder, file, oldText, newText } of plans) {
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
      await vscode.commands.executeCommand('vscode.diff', left, right, `Claude Review: ${folder.name} settings.local.json (current vs proposed)`);
    }
    const n = plans.length;
    const answer = await vscode.window.showInformationMessage(`Write hook entries to ${n} folder${n === 1 ? '' : 's'}?`, { modal: true }, 'Write');
    await closePreviewTabs(); // release the real settings file the preview held open, whatever the answer
    if (answer !== 'Write') return reportFailures();

    const done: vscode.WorkspaceFolder[] = [];
    for (const { folder, file, oldText, newText } of plans) {
      try {
        if (readText(file) !== oldText) {
          failures.push(`${folder.name}: settings.local.json changed while previewing; run Enable again`);
          continue;
        }
        const dirExisted = fs.existsSync(path.dirname(file));
        await writeText(file, newText);
        // Remember a file (and folder) Enable created, so Disable can take it away again; never one the user had.
        await setCreated(file, oldText === undefined ? { dir: !dirExisted } : undefined);
        done.push(folder);
      } catch (e) {
        failures.push(`${folder.name}: ${writeErrorHint(e)}`);
      }
    }
    if (done.length > 0) void vscode.window.showInformationMessage(`Claude Review enabled in ${names(done)}.`);
    reportFailures();
  };

  /** Remove our hooks from one folder; says what it found. */
  const disableOne = async (folder: vscode.WorkspaceFolder): Promise<'disabled' | 'nofile' | 'off'> => {
    const file = settingsFile(folder);
    const text = readText(file);
    if (text === undefined) {
      await setCreated(file, undefined);
      return 'nofile';
    }
    const parsed = parseSettings(text);
    if (!isEnabled(parsed)) {
      await setCreated(file, undefined);
      return 'off';
    }
    const rest = removeHooks(parsed);
    const ours = created()[norm(file)];
    if (ours && Object.keys(rest).length === 0) {
      // Enable created this file and nothing else is in it now: remove it (and the .claude folder it created, if empty).
      await retryTransient(async () => fs.rmSync(file, { force: true }));
      if (ours.dir) {
        try {
          fs.rmdirSync(path.dirname(file));
        } catch {
          // not empty (something else lives there now): keep it
        }
      }
    } else await writeSettings(file, rest);
    await setCreated(file, undefined);
    return 'disabled';
  };

  const enable = async (): Promise<void> => {
    try {
      const folders = await pickFolders('enable');
      if (folders) await enableFolders(folders);
    } catch (e) {
      reportError(e, out);
    }
  };

  const disable = async (): Promise<void> => {
    try {
      const folders = await pickFolders('disable');
      if (!folders) return;
      const done: vscode.WorkspaceFolder[] = [];
      const failures: string[] = [];
      let last: 'disabled' | 'nofile' | 'off' = 'off';
      for (const folder of folders) {
        try {
          last = await disableOne(folder);
          if (last === 'disabled') done.push(folder);
        } catch (e) {
          failures.push(`${folder.name}: ${errText(e)}`);
        }
      }
      if (done.length > 0) void vscode.window.showInformationMessage(`Claude Review disabled in ${names(done)}.`);
      else if (failures.length === 0) {
        void vscode.window.showInformationMessage(
          last === 'nofile'
            ? 'Claude Review: no settings file here; nothing to disable.'
            : 'Claude Review hooks are not enabled in this workspace.',
        );
      }
      if (failures.length > 0) {
        for (const f of failures) out.appendLine(`error: ${f}`);
        void vscode.window.showErrorMessage(`Claude Review: not disabled in ${failures.join('; ')}.`);
      }
    } catch (e) {
      reportError(e, out);
    }
  };

  let offering = false;
  /** Enabled in some folders but not others: offer the rest (unless the user said not to for that folder). */
  const offerMissing = async (): Promise<void> => {
    if (offering) return;
    offering = true;
    try {
      const folders = vscode.workspace.workspaceFolders ?? [];
      const on = folders.filter(folderEnabled);
      if (on.length === 0) return;
      const skip = new Set(ctx.globalState.get<string[]>(NO_OFFER_KEY, []));
      const missing = folders.filter((f) => !folderEnabled(f) && !skip.has(norm(f.uri.fsPath)));
      if (missing.length === 0) return;
      const dont = `Don't Ask for ${names(missing)}`;
      const choice = await vscode.window.showInformationMessage(
        `Claude Review is on in ${names(on)} but not in ${names(missing)}. Enable there too?`,
        'Enable',
        'Not Now',
        dont,
      );
      if (choice === 'Enable') await enableFolders(missing);
      else if (choice === dont) {
        await ctx.globalState.update(NO_OFFER_KEY, [...new Set([...skip, ...missing.map((f) => norm(f.uri.fsPath))])]);
      }
    } catch (e) {
      out.appendLine(`offer failed: ${errText(e)}`);
    } finally {
      offering = false;
    }
  };

  ctx.subscriptions.push(
    vscode.commands.registerCommand('claudeReview.enable', enable),
    vscode.commands.registerCommand('claudeReview.disable', disable),
    vscode.workspace.onDidChangeWorkspaceFolders((e) => {
      if (e.added.length === 0) return;
      void refreshStalePaths(ctx.extensionPath, hookJs, out, e.added);
      void offerMissing();
    }),
  );

  void refreshStalePaths(ctx.extensionPath, hookJs, out);
  void offerMissing();
}

function reportError(e: unknown, out: vscode.OutputChannel): void {
  const msg = e instanceof Error ? e.message : String(e);
  out.appendLine(`error: ${msg}`);
  void vscode.window.showErrorMessage(
    e instanceof SettingsParseError ? `Claude Review: ${msg}. Nothing was written.` : `Claude Review: ${msg}`,
  );
}

/** After an extension upgrade the install path changes; silently re-point enabled workspaces. */
async function refreshStalePaths(
  extensionPath: string,
  hookJs: string,
  out: vscode.OutputChannel,
  only?: readonly vscode.WorkspaceFolder[],
): Promise<void> {
  try {
    const want = norm(extensionPath);
    for (const folder of only ?? vscode.workspace.workspaceFolders ?? []) {
      try {
        const file = settingsFile(folder);
        const text = readText(file);
        if (text === undefined) continue;
        const settings = parseSettings(text);
        if (!isEnabled(settings)) continue;
        if (allCommands(settings).every((c) => norm(c).includes(want)) && hasCurrentMatcher(settings)) continue;
        await writeSettings(file, mergeHooks(settings, hookJs));
        out.appendLine(`refreshed stale hook path/matcher in ${file}`);
      } catch (e) {
        out.appendLine(`refresh failed for ${folder.uri.fsPath}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  } catch (e) {
    out.appendLine(`refresh failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}
