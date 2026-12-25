import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { __cancelForTests, __setGenerateForTests, registerCommitMessage } from './commitMsg/command';
import { registerFixWithClaude } from './edit/codeAction';
import { __cancelEditForTests, __setEditorForTests, registerInlineEdit } from './edit/command';
import { registerHistorySummary } from './history/aiSummary';
import { registerInstaller } from './install/installer';
import { waitForOldCopy } from './install/oldCopyFlow';
import { isEnabled, parseSettings } from './install/settings';
import { storageDirFor } from './shared/paths';
import { registerCheckSetup } from './ui/checkSetupCommand';
import { BASELINE_SCHEME, BaselineContentProvider } from './ui/baselineProvider';
import { CHAT_BAR_VIEWS, ChatBarProvider, trackClaudeCode } from './ui/chatBar';
import { HunkCodeLensProvider, HunkHoverProvider } from './ui/codeLens';
import { CheckpointProvider, HISTORY_SCHEME } from './ui/checkpointProvider';
import { registerCommands } from './ui/commands';
import { ReviewDecorationProvider } from './ui/fileDecorations';
import { DiffSettings } from './ui/diffSettings';
import { registerHistoryCommands } from './ui/historyCommands';
import { HistoryFeed } from './ui/historyFeed';
import { HunkView } from './ui/hunkView';
import { OverviewPanel, watchStop } from './ui/overview';
import { Lifecycle } from './ui/lifecycle';
import { PositionStatus } from './ui/position';
import { keyFor } from './ui/keyLabel';
import { NoticeWatcher } from './ui/notices';
import { ReviewStatusBar } from './ui/statusBar';
import { StoreSet } from './ui/stores';
import { confirmDisableStorage, refusalOf, registerStorageCommands, runPruneIfDue, runPruneNow, setCleanUpForTests, setDisablePromptForTests } from './ui/storageCommands';
import { ReviewTreeProvider } from './ui/tree';
import { vscodeIO } from './ui/vscodeIO';
import { registerUpdater } from './update/updater';

function folderEnabled(folder: vscode.WorkspaceFolder): boolean {
  try {
    const text = fs.readFileSync(path.join(folder.uri.fsPath, '.claude', 'settings.local.json'), 'utf8');
    return isEnabled(parseSettings(text));
  } catch {
    return false;
  }
}

/**
 * Keeps the `claudeReview.enabled` context key (welcome view button) in sync with settings. Returns the update: on Linux
 * the watcher can miss a file made in the same moment as its folder, so Enable and Disable call it too.
 */
function trackEnabled(ctx: vscode.ExtensionContext): () => void {
  const update = () =>
    void vscode.commands.executeCommand(
      'setContext',
      'claudeReview.enabled',
      (vscode.workspace.workspaceFolders ?? []).some(folderEnabled),
    );
  const watcher = vscode.workspace.createFileSystemWatcher('**/.claude/settings.local.json');
  ctx.subscriptions.push(
    watcher,
    watcher.onDidCreate(update),
    watcher.onDidChange(update),
    watcher.onDidDelete(update),
    vscode.workspace.onDidChangeWorkspaceFolders(update),
  );
  update();
  return update;
}

const HOOK_SETTINGS = ['trackBash', 'snapshotBudgetSeconds', 'history.maxTurns', 'history.maxMB'];

/** A number from settings.json can be out of range; a user who asks for more than the maximum gets the maximum. */
const inRange = (value: unknown, min: number, max: number, fallback: number): number =>
  typeof value === 'number' && value >= 0 ? Math.min(max, Math.max(min, value)) : fallback;

/** Write the settings the hook needs into <storageDir>/config.json of each folder: it cannot read the editor's settings. */
export function writeHookConfig(folders: readonly vscode.WorkspaceFolder[] = vscode.workspace.workspaceFolders ?? []): void {
  const cfg = vscode.workspace.getConfiguration('claudeReview');
  const trackBash = cfg.get<boolean>('trackBash', true);
  const snapshotBudgetSeconds = cfg.get<number>('snapshotBudgetSeconds', 20);
  for (const folder of folders) {
    try {
      const dir = storageDirFor(folder.uri.fsPath);
      fs.mkdirSync(dir, { recursive: true });
      const own = vscode.workspace.getConfiguration('claudeReview.history', folder.uri);
      const historyMaxTurns = Math.floor(inRange(own.get('maxTurns'), 0, 200, 20));
      const historyMaxMB = inRange(own.get('maxMB'), 10, 5000, 200);
      const text = JSON.stringify({ trackBash, snapshotBudgetSeconds, historyMaxTurns, historyMaxMB });
      const file = path.join(dir, 'config.json');
      // Through a rename: a hook that reads a half-written file would work with the defaults.
      const temp = `${file}.${process.pid}.tmp`;
      try {
        fs.writeFileSync(temp, text);
        fs.renameSync(temp, file);
      } catch {
        fs.rmSync(temp, { force: true });
        fs.writeFileSync(file, text); // Windows refuses the rename while a hook has the file open
      }
    } catch {
      // best effort: the hook defaults to on when config.json is missing
    }
  }
}

/** Keeps config.json up to date with the settings. */
function syncHookConfig(ctx: vscode.ExtensionContext): void {
  const write = () => writeHookConfig();
  ctx.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (HOOK_SETTINGS.some((s) => e.affectsConfiguration(`claudeReview.${s}`))) write();
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(write),
  );
  write();
}

let activeHunkView: HunkView | undefined;

export function activate(ctx: vscode.ExtensionContext) {
  const out = vscode.window.createOutputChannel('Claude Reviewer');
  ctx.subscriptions.push(out);
  if (waitForOldCopy(ctx, out)) return undefined;
  let liveNotices: NoticeWatcher | undefined;
  let updateEnabled: (() => void) | undefined;
  let liveStores: StoreSet | undefined; // built below; Disable reaches it through these hooks
  try {
    registerInstaller(ctx, out, {
      beforeDisable: async (folders) =>
        liveStores ? confirmDisableStorage(folders, liveStores) : { proceed: [...folders], deleteFor: [] }, // no store: remove hooks only, delete nothing
      settingsWritten: () => updateEnabled?.(),
      recheckDisable: (folder) => refusalOf(folder.uri.fsPath),
      afterDisable: async (deleted) => {
        for (const f of deleted) {
          liveNotices?.reset(f); // before resetFolder: its change event makes the notice watcher watch the new folder
          liveStores?.resetFolder(f);
        }
        writeHookConfig(deleted);
      },
    });
  } catch (e) {
    out.appendLine(`activation error: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
  }

  registerCheckSetup(ctx, out); // on its own: it must also work when the rest does not

  try {
    registerUpdater(ctx, out);
  } catch (e) {
    out.appendLine(`updater error: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
  }

  try {
    const stores = new StoreSet(vscodeIO, out);
    liveStores = stores;
    const history = new HistoryFeed(stores, (line) => out.appendLine(line));
    const tree = new ReviewTreeProvider(stores, history);
    const decorations = new ReviewDecorationProvider(stores);
    const statusBar = new ReviewStatusBar(stores);
    const baselines = new BaselineContentProvider(stores);
    const lenses = new HunkCodeLensProvider(stores);
    const hunkView = new HunkView(ctx, stores);
    activeHunkView = hunkView;
    const bindings = (ctx.extension.packageJSON?.contributes?.keybindings ?? []) as { command: string; key: string; mac?: string }[];
    const position = new PositionStatus(stores, hunkView);
    const mac = process.platform === 'darwin';
    const overview = new OverviewPanel(stores, history, {
      keep: keyFor(bindings, 'claudeReview.acceptHunk', mac),
      undo: keyFor(bindings, 'claudeReview.rejectHunk', mac),
      next: keyFor(bindings, 'claudeReview.nextHunk', mac),
      prev: keyFor(bindings, 'claudeReview.prevHunk', mac),
    }, (line) => out.appendLine(line));
    const lifecycle = new Lifecycle(stores, statusBar);
    const notices = new NoticeWatcher(stores, statusBar, ctx.globalState, out);
    liveNotices = notices;
    const chatBar = new ChatBarProvider(stores);
    ctx.subscriptions.push(
      stores,
      history,
      tree,
      decorations,
      statusBar,
      baselines,
      lenses,
      position,
      hunkView,
      overview,
      lifecycle,
      notices,
      watchStop(stores, overview),
      vscode.window.registerTreeDataProvider('claudeReview.files', tree),
      chatBar,
      trackClaudeCode(),
      ...CHAT_BAR_VIEWS.map((id) => vscode.window.registerWebviewViewProvider(id, chatBar)),
      vscode.window.registerFileDecorationProvider(decorations),
      vscode.workspace.registerTextDocumentContentProvider(BASELINE_SCHEME, baselines),
      vscode.workspace.registerTextDocumentContentProvider(HISTORY_SCHEME, new CheckpointProvider(stores)),
      vscode.languages.registerCodeLensProvider([{ scheme: 'file' }, { scheme: BASELINE_SCHEME }], lenses),
      vscode.languages.registerHoverProvider({ scheme: 'file' }, new HunkHoverProvider(stores)),
    );
    registerCommands(ctx, stores, out, hunkView, overview);
    registerCommitMessage(ctx, stores, out);
    registerInlineEdit(ctx, stores, out);
    registerFixWithClaude(ctx, stores, out);
    registerHistoryCommands(ctx, stores, history, out);
    registerHistorySummary(ctx, stores, history, out);
    registerStorageCommands(ctx, stores, out, (f) => {
      liveNotices?.reset(f); // before resetFolder (done by the command): its change event makes the notice watcher watch the new folder
      writeHookConfig([f]);
    });
    updateEnabled = trackEnabled(ctx);
    syncHookConfig(ctx);
    void runPruneIfDue(ctx.globalState, out);
    // Test-only API.
    return {
      _test: {
        stores: stores.stores,
        history,
        tree,
        decorations,
        statusBar,
        position,
        chatBar,
        lifecycle,
        createDiffSettings: (windowId: string, now: () => number, state: vscode.Memento = ctx.globalState) =>
          new DiffSettings(state, windowId, now),
        storage: {
          runPrune: () => runPruneNow(ctx.globalState, out),
          memento: ctx.globalState,
          setDisablePrompt: setDisablePromptForTests,
          setCleanUp: setCleanUpForTests,
          confirmDisable: (folders: readonly vscode.WorkspaceFolder[]) => confirmDisableStorage(folders, stores),
        },
        inlineEdit: { setEditor: __setEditorForTests, cancel: __cancelEditForTests },
        commitMessage: { setGenerate: __setGenerateForTests, cancel: __cancelForTests },
        overview: { panel: overview, html: () => overview.html, probe: () => overview.lastProbe, post: (msg: unknown) => overview.handle(msg) },
      },
    };
  } catch (e) {
    out.appendLine(`activation error: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
    return undefined;
  }
}

/** Best-effort: give the user's diffEditor settings back if this window was the last live owner. */
export async function deactivate(): Promise<void> {
  await activeHunkView?.shutdown().catch(() => undefined);
}
