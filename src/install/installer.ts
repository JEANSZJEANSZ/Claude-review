import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { findClaude } from '../commitMsg/claudeCli';
import { whichOnPath } from '../commitMsg/which';
import { MSG_NEWER_DATA } from '../shared/record';
import { noLinks } from '../ui/noLinks';
import { protectStorage, storageDirFor, storageRoot } from '../shared/paths';
import { MSG_RUNNING, deleteStorage } from '../store/storageAdmin';
import { claudeVersion, readCliVersion, turnEndSupported } from './claudeVersion';
import { forgetProjects } from './oldCopy';
import { restoreAfterOldCopy } from './oldCopyFlow';
import { refreshWithRetry } from './refreshKnown';
import { allCommands, writeErrorHint, hooksUpToDate, isEnabled, mergeHooks, parseSettings, SettingsParseError } from './settings';
import {
  normPath as norm,
  type CreatedEntry,
  createdRegistryReadable,
  importCreated,
  linkLeavingProject,
  readCreated,
  updateCreated,
  readText,
  registerProject,
  removeHooksFromFile,
  serialize,
  settingsFilePath,
  writeSettings,
  writeText,
} from './settingsFile';

const SCHEME = 'claude-review-settings';
/** globalState key: settings files Enable created (and whether it created their `.claude` folder too). */
/** globalState flag: the created-files import into the file registry has run. */
const IMPORTED_KEY = 'claudeReview.createdImported';
const CREATED_KEY = 'claudeReview.createdSettingsFiles';
type Created = Record<string, { dir: boolean }>;

class PreviewProvider implements vscode.TextDocumentContentProvider {
  private docs = new Map<string, string>();
  set(uri: vscode.Uri, text: string): void {
    this.docs.set(uri.toString(), text);
  }
  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.docs.get(uri.toString()) ?? '';
  }
}

let cliVersion: Promise<string | undefined> | undefined;

/** Asked once per window, and only without the Claude Code extension. */
function cliClaudeVersion(): Promise<string | undefined> {
  return (cliVersion ??= (async () => {
    const bin = findClaude({
      // `claudePath` has machine scope, so a workspace's settings cannot set it.
      setting: vscode.workspace.getConfiguration('claudeReview.commitMessage').get<string>('claudePath', '') ?? '',
      extensionPaths: [],
      platform: process.platform,
      exists: (p) => fs.existsSync(p),
      which: whichOnPath,
      readFile: (p) => {
        try {
          return fs.readFileSync(p, 'utf8');
        } catch {
          return undefined;
        }
      },
    });
    return bin ? readCliVersion(bin) : undefined;
  })());
}

/** Whether the installed Claude Code knows the hook events that end a turn without Stop. */
const turnEnd = async (): Promise<boolean> =>
  turnEndSupported(await claudeVersion(vscode.extensions.getExtension('anthropic.claude-code')?.packageJSON?.version, cliClaudeVersion));

/** Storage that an older version made can be opened by other users of the machine. */
function protectKnownStorage(out: vscode.OutputChannel): void {
  const root = storageRoot();
  let names: string[] = [];
  try {
    names = fs.readdirSync(root).filter((n) => /^[0-9a-f]{16}$/.test(n));
  } catch {
    // no storage yet
  }
  // This runs first in a window, so a missing root is made here, closed from the start.
  for (const m of protectStorage(root, names.map((n) => path.join(root, n)), { create: true })) out.appendLine(m);
}

const settingsFile = (folder: vscode.WorkspaceFolder): string => settingsFilePath(folder.uri.fsPath);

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
    void vscode.window.showErrorMessage('Claude Reviewer: open a workspace folder first.');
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
    void vscode.window.showInformationMessage('Claude Reviewer hooks are not enabled in any workspace folder.');
    return undefined;
  }
  const picked = await vscode.window.showQuickPick(items, {
    canPickMany: true,
    placeHolder: mode === 'enable' ? 'Enable Claude Reviewer in these folders' : 'Disable Claude Reviewer in these folders',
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

function refuseOutsideLink(folder: vscode.WorkspaceFolder): void {
  const name = linkLeavingProject(folder.uri.fsPath);
  if (name) throw new Error(`${name} is a link that leads outside this project, so Claude Reviewer does not write there. Replace the link with a real one, then run Enable again`);
}

/** Hooks the Disable flow calls so the storage layer can ask first and clean up after (see `ui/storageCommands.ts`). */
export interface InstallerHooks {
  /** `confirmed`: the folders of `deleteFor` where the user agreed to delete pending changes. */
  beforeDisable?(folders: readonly vscode.WorkspaceFolder[]): Promise<{ proceed: vscode.WorkspaceFolder[]; deleteFor: vscode.WorkspaceFolder[]; confirmed?: vscode.WorkspaceFolder[] }>;
  afterDisable?(deleted: vscode.WorkspaceFolder[]): Promise<void>;
  /** After Enable or Disable wrote settings files. */
  settingsWritten?(): void;
  /** After the questions: why this folder must be left alone now (a turn started meanwhile), or undefined. */
  recheckDisable?(folder: vscode.WorkspaceFolder): Promise<string | undefined>;
}

export function registerInstaller(ctx: vscode.ExtensionContext, out: vscode.OutputChannel, hooks: InstallerHooks = {}): void {
  const hookJs = path.join(ctx.extensionPath, 'dist', 'hook.js');
  const provider = new PreviewProvider();
  protectKnownStorage(out);
  let seq = 0;
  ctx.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider(SCHEME, provider));
  const created = (): Created => ({ ...ctx.globalState.get<Created>(CREATED_KEY, {}) });
  const setCreated = (file: string, entry: { dir: boolean } | undefined): Thenable<void> => {
    const all = created();
    if (entry) all[norm(file)] = entry;
    else delete all[norm(file)];
    mirrorCreated(norm(file), entry);
    return ctx.globalState.update(CREATED_KEY, all);
  };
  /**
   * Keep <storage>/created-settings.json in step with globalState (the uninstall script cannot read globalState).
   * Per-key update, so another editor's entries survive. A failed removal is retried once, then reported:
   * a stale entry could let uninstall delete a file the user has since written.
   */
  const mirrorCreated = (key: string, entry: CreatedEntry | undefined): void => {
    // Nothing recorded, nothing to remove or warn about. An unreadable registry reads as {}, so it proves nothing: go on.
    if (entry === undefined && createdRegistryReadable() && !(key in readCreated())) return;
    for (let attempt = 1; ; attempt++) {
      try {
        updateCreated(key, entry);
        return;
      } catch (e) {
        if (entry === undefined && attempt < 2) continue;
        out.appendLine(`created-settings update failed: ${errText(e)}`);
        if (entry === undefined) {
          void vscode.window.showWarningMessage(
            'Claude Reviewer: could not update its record of created settings files. Uninstalling may leave an empty settings file.',
          );
        }
        return;
      }
    }
  };
  // One-time import (per editor install): entries recorded before 0.6.0 that the file registry lacks.
  if (!ctx.globalState.get<boolean>(IMPORTED_KEY, false)) {
    let importError = '';
    if (importCreated(created(), false, undefined, (e) => (importError = `: ${errText(e)}`))) {
      // registerInstaller is synchronous, so the flag write cannot be awaited here; observe its failure instead.
      Promise.resolve(ctx.globalState.update(IMPORTED_KEY, true)).catch((e) =>
        out.appendLine(`created-settings import flag not saved (import runs again next activation): ${errText(e)}`),
      );
    } else out.appendLine(`created-settings import failed${importError}; will retry next activation`);
  }

  /** Preview, confirm once, then write each folder independently; failures are reported by folder name. */
  const enableFolders = async (folders: vscode.WorkspaceFolder[]): Promise<void> => {
    const failures: string[] = [];
    const plans: Plan[] = [];
    const withTurnEnd = await turnEnd();
    for (const folder of folders) {
      try {
        refuseOutsideLink(folder);
        const file = settingsFile(folder);
        const oldText = readText(file);
        const newText = serialize(mergeHooks(parseSettings(oldText ?? ''), hookJs, { turnEnd: withTurnEnd }));
        plans.push({ folder, file, oldText, newText });
      } catch (e) {
        failures.push(`${folder.name}: ${errText(e)}`);
      }
    }
    const reportFailures = (): void => {
      if (failures.length === 0) return;
      for (const f of failures) out.appendLine(`error: ${f}`);
      void vscode.window.showErrorMessage(noLinks(`Claude Reviewer: not enabled in ${failures.join('; ')}. Nothing was written there.`));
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
      await vscode.commands.executeCommand('vscode.diff', left, right, `Claude Reviewer: ${folder.name} settings.local.json (current vs proposed)`);
    }
    const n = plans.length;
    const answer = await vscode.window.showInformationMessage(`Write hook entries to ${n} folder${n === 1 ? '' : 's'}?`, { modal: true }, 'Write');
    await closePreviewTabs(); // release the real settings file the preview held open, whatever the answer
    if (answer !== 'Write') return reportFailures();

    const done: vscode.WorkspaceFolder[] = [];
    for (const { folder, file, oldText, newText } of plans) {
      try {
        refuseOutsideLink(folder); // it can have changed while the preview was open
        if (readText(file) !== oldText) {
          failures.push(`${folder.name}: settings.local.json changed while previewing; run Enable again`);
          continue;
        }
        const dirExisted = fs.existsSync(path.dirname(file));
        await writeText(file, newText);
        // Remember a file (and folder) Enable created, so Disable can take it away again; never one the user had.
        await setCreated(file, oldText === undefined ? { dir: !dirExisted } : undefined);
        try {
          registerProject(folder.uri.fsPath);
        } catch (e) {
          out.appendLine(`enabled-projects update failed: ${errText(e)}`);
        }
        done.push(folder);
      } catch (e) {
        failures.push(`${folder.name}: ${writeErrorHint(e)}`);
      }
    }
    hooks.settingsWritten?.();
    if (done.length > 0) void vscode.window.showInformationMessage(noLinks(`Claude Reviewer enabled in ${names(done)}.`));
    reportFailures();
  };

  /** Remove our hooks from one folder; says what it found. */
  const disableOne = async (folder: vscode.WorkspaceFolder): Promise<'disabled' | 'nofile' | 'off'> => {
    const file = settingsFile(folder);
    // The registry file first: VS Code can hand back an older globalState for a moment after it was saved.
    const outcome = await removeHooksFromFile(file, { created: readCreated()[norm(file)] ?? created()[norm(file)] });
    await setCreated(file, undefined);
    await forgetProjects(ctx.globalState, [folder.uri.fsPath]);
    return outcome === 'nofile' || outcome === 'off' ? outcome : 'disabled';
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
      let folders = await pickFolders('disable');
      if (!folders) return;
      // Storage is asked about (and deleted) only where our hooks are on; any other folder keeps today's behavior.
      let deleteFor: vscode.WorkspaceFolder[] = [];
      let confirmed: vscode.WorkspaceFolder[] = [];
      if (hooks.beforeDisable) {
        const on = folders.filter(folderEnabled);
        if (on.length > 0) {
          const plan = await hooks.beforeDisable(on);
          const keep = new Set(plan.proceed.map((f) => f.uri.toString()));
          folders = folders.filter((f) => !on.includes(f) || keep.has(f.uri.toString()));
          deleteFor = plan.deleteFor;
          confirmed = plan.confirmed ?? [];
          if (folders.length === 0) return; // Cancel or refused: nothing changes
        }
      }
      const done: vscode.WorkspaceFolder[] = [];
      const deleted: vscode.WorkspaceFolder[] = [];
      const failures: string[] = [];
      const refused: string[] = [];
      let last: 'disabled' | 'nofile' | 'off' = 'off';
      for (const folder of folders) {
        try {
          // The questions can take long: a turn that started meanwhile keeps its hooks (its Stop hook must still run).
          if (hooks.recheckDisable && folderEnabled(folder)) {
            const why = await hooks.recheckDisable(folder);
            if (why) {
              refused.push(`${folder.name} (${why})`);
              continue;
            }
          }
          last = await disableOne(folder);
          if (last === 'disabled') done.push(folder);
          if (deleteFor.includes(folder)) {
            // Re-checks everything under the lock; a turn may have started since the question. Never forced.
            const res = await deleteStorage(storageDirFor(folder.uri.fsPath), { allowPending: confirmed.includes(folder), allowOpen: true });
            if (res.ok) deleted.push(folder);
            else {
              out.appendLine(`Undo data kept for ${folder.uri.fsPath}: ${res.reason}`);
              const why = res.reason === 'running' || res.reason === 'locked' ? MSG_RUNNING : res.reason === 'pending' ? 'It has changes to review.' : res.reason === 'history' ? 'It has history from a new prompt.' : res.reason === 'newer' ? MSG_NEWER_DATA : `it could not be deleted (${res.reason}).`;
              void vscode.window.showWarningMessage(noLinks(`Claude Reviewer: hooks removed in ${folder.name}, but its Undo data was kept. ${why}`));
            }
          }
        } catch (e) {
          failures.push(`${folder.name}: ${errText(e)}`);
        }
      }
      hooks.settingsWritten?.();
      if (deleted.length > 0 && hooks.afterDisable) {
        try {
          await hooks.afterDisable(deleted);
        } catch (e) {
          out.appendLine(`after-disable failed: ${errText(e)}`);
        }
      }
      if (refused.length > 0) {
        for (const r of refused) out.appendLine(`not disabled: ${r}`);
        void vscode.window.showWarningMessage(noLinks(`Claude Reviewer: not disabled in ${refused.join('; ')}. Try again when Claude has finished.`));
      }
      if (done.length > 0) void vscode.window.showInformationMessage(noLinks(`Claude Reviewer disabled in ${names(done)}.`));
      else if (failures.length === 0 && refused.length === 0) {
        void vscode.window.showInformationMessage(
          last === 'nofile'
            ? 'Claude Reviewer: no settings file here; nothing to disable.'
            : 'Claude Reviewer hooks are not enabled in this workspace.',
        );
      }
      if (failures.length > 0) {
        for (const f of failures) out.appendLine(`error: ${f}`);
        void vscode.window.showErrorMessage(noLinks(`Claude Reviewer: not disabled in ${failures.join('; ')}.`));
      }
    } catch (e) {
      reportError(e, out);
    }
  };

  let offering = false;
  /** Folders that got "Don't Ask" in this window: globalState can lose it for a moment (see disableOne). */
  const declined = new Set<string>();
  /** Enabled in some folders but not others: offer the rest (unless the user said not to for that folder). */
  const offerMissing = async (): Promise<void> => {
    if (offering) return;
    offering = true;
    try {
      const folders = vscode.workspace.workspaceFolders ?? [];
      const on = folders.filter(folderEnabled);
      if (on.length === 0) return;
      const skip = new Set([...ctx.globalState.get<string[]>(NO_OFFER_KEY, []), ...declined]);
      const missing = folders.filter((f) => !folderEnabled(f) && !skip.has(norm(f.uri.fsPath)));
      if (missing.length === 0) return;
      const dont = `Don't Ask for ${names(missing)}`;
      const choice = await vscode.window.showInformationMessage(
        noLinks(`Claude Reviewer is on in ${names(on)} but not in ${names(missing)}. Enable there too?`),
        'Enable',
        'Not Now',
        dont,
      );
      if (choice === 'Enable') await enableFolders(missing);
      else if (choice === dont) {
        for (const f of missing) declined.add(norm(f.uri.fsPath));
        await ctx.globalState.update(NO_OFFER_KEY, [...new Set([...skip, ...declined])]);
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
  restoreAfterOldCopy(ctx, out, turnEnd, () => hooks.settingsWritten?.());
  void offerMissing();
  // Known projects that are not open here: after an update their hook entries point into the deleted old extension
  // folder. Runs a little after activation, within a time budget, and never delays or breaks activation.
  let refreshOthers: ReturnType<typeof refreshWithRetry> | undefined;
  let disposed = false;
  const startOthers = setTimeout(async () => {
    const withTurnEnd = await turnEnd().catch(() => false);
    if (disposed) return;
    refreshOthers = refreshWithRetry({
      extensionDir: ctx.extensionPath,
      hookJs,
      turnEnd: withTurnEnd,
      // Read at call time: a project opened since the first run is the open-folder refresh's job.
      skip: (dir) => (vscode.workspace.workspaceFolders ?? []).some((f) => norm(f.uri.fsPath) === norm(dir)),
      deadlineMs: 60000,
      perProjectMs: 10000,
      retryDelayMs: 60000,
      log: (m) => out.appendLine(m),
    });
    refreshOthers.done.catch((e) => out.appendLine(`refresh of other projects failed: ${errText(e)}`));
  }, 3000);
  ctx.subscriptions.push({
    dispose: () => {
      disposed = true;
      clearTimeout(startOthers);
      refreshOthers?.dispose();
    },
  });
}

function reportError(e: unknown, out: vscode.OutputChannel): void {
  const msg = e instanceof Error ? e.message : String(e);
  out.appendLine(`error: ${msg}`);
  void vscode.window.showErrorMessage(
    noLinks(e instanceof SettingsParseError ? `Claude Reviewer: ${msg}. Nothing was written.` : `Claude Reviewer: ${msg}`),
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
    const withTurnEnd = await turnEnd();
    for (const folder of only ?? vscode.workspace.workspaceFolders ?? []) {
      try {
        const file = settingsFile(folder);
        const text = readText(file);
        if (text === undefined) continue;
        const settings = parseSettings(text);
        if (!isEnabled(settings)) continue;
        if (hooksUpToDate(settings, want, norm, { turnEnd: withTurnEnd })) continue;
        await writeSettings(file, mergeHooks(settings, hookJs, { turnEnd: withTurnEnd }));
        out.appendLine(`refreshed stale hook path/matcher/command/events in ${file}`);
      } catch (e) {
        out.appendLine(`refresh failed for ${folder.uri.fsPath}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  } catch (e) {
    out.appendLine(`refresh failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}
