import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { __cancelForTests, __setGenerateForTests, hasGitRepository, registerCommitMessage, watchGitRepositories } from './commitMsg/command';
import { registerInstaller } from './install/installer';
import { isEnabled, parseSettings } from './install/settings';
import { storageDirFor } from './shared/paths';
import { BASELINE_SCHEME, BaselineContentProvider } from './ui/baselineProvider';
import { CHAT_BAR_VIEWS, ChatBarProvider, trackClaudeCode } from './ui/chatBar';
import { HunkCodeLensProvider, HunkHoverProvider } from './ui/codeLens';
import { registerCommands } from './ui/commands';
import { ReviewDecorationProvider } from './ui/fileDecorations';
import { DiffSettings } from './ui/diffSettings';
import { HunkView } from './ui/hunkView';
import { OverviewPanel, watchStop } from './ui/overview';
import { Lifecycle } from './ui/lifecycle';
import { PositionStatus } from './ui/position';
import { keyFor } from './ui/keyLabel';
import { NoticeWatcher } from './ui/notices';
import { ReviewStatusBar } from './ui/statusBar';
import { StoreSet } from './ui/stores';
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

/** Keeps the `claudeReview.enabled` context key (welcome view button) in sync with settings. */
function trackEnabled(ctx: vscode.ExtensionContext): void {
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
}

/** Mirrors `claudeReview.trackBash` and `claudeReview.snapshotBudgetSeconds` into <storageDir>/config.json, where the hook reads it. */
function syncHookConfig(ctx: vscode.ExtensionContext): void {
  const write = () => {
    const cfg = vscode.workspace.getConfiguration('claudeReview');
    const trackBash = cfg.get<boolean>('trackBash', true);
    const snapshotBudgetSeconds = cfg.get<number>('snapshotBudgetSeconds', 20);
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      try {
        const dir = storageDirFor(folder.uri.fsPath);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ trackBash, snapshotBudgetSeconds }));
      } catch {
        // best effort: the hook defaults to on when config.json is missing
      }
    }
  };
  ctx.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('claudeReview.trackBash') || e.affectsConfiguration('claudeReview.snapshotBudgetSeconds')) write();
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(write),
  );
  write();
}

let activeHunkView: HunkView | undefined;

export function activate(ctx: vscode.ExtensionContext) {
  const out = vscode.window.createOutputChannel('Claude Review');
  ctx.subscriptions.push(out);
  try {
    registerInstaller(ctx, out);
  } catch (e) {
    out.appendLine(`activation error: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
  }

  try {
    registerUpdater(ctx, out);
  } catch (e) {
    out.appendLine(`updater error: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
  }

  try {
    const stores = new StoreSet(vscodeIO, out);
    const tree = new ReviewTreeProvider(stores);
    const decorations = new ReviewDecorationProvider(stores);
    const statusBar = new ReviewStatusBar(stores);
    const baselines = new BaselineContentProvider(stores);
    const lenses = new HunkCodeLensProvider(stores);
    const hunkView = new HunkView(ctx, stores);
    activeHunkView = hunkView;
    const bindings = (ctx.extension.packageJSON?.contributes?.keybindings ?? []) as { command: string; key: string; mac?: string }[];
    const position = new PositionStatus(stores, hunkView);
    const mac = process.platform === 'darwin';
    const overview = new OverviewPanel(stores, {
      keep: keyFor(bindings, 'claudeReview.acceptHunk', mac),
      undo: keyFor(bindings, 'claudeReview.rejectHunk', mac),
      next: keyFor(bindings, 'claudeReview.nextHunk', mac),
      prev: keyFor(bindings, 'claudeReview.prevHunk', mac),
    }, (line) => out.appendLine(line), hasGitRepository);
    const lifecycle = new Lifecycle(stores, statusBar);
    const notices = new NoticeWatcher(stores, statusBar, ctx.globalState, out);
    const chatBar = new ChatBarProvider(stores);
    ctx.subscriptions.push(
      stores,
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
      watchGitRepositories(() => overview.refresh()),
      vscode.window.registerTreeDataProvider('claudeReview.files', tree),
      chatBar,
      trackClaudeCode(),
      ...CHAT_BAR_VIEWS.map((id) => vscode.window.registerWebviewViewProvider(id, chatBar)),
      vscode.window.registerFileDecorationProvider(decorations),
      vscode.workspace.registerTextDocumentContentProvider(BASELINE_SCHEME, baselines),
      vscode.languages.registerCodeLensProvider([{ scheme: 'file' }, { scheme: BASELINE_SCHEME }], lenses),
      vscode.languages.registerHoverProvider({ scheme: 'file' }, new HunkHoverProvider(stores)),
    );
    registerCommands(ctx, stores, out, hunkView, overview);
    registerCommitMessage(ctx, stores, out);
    trackEnabled(ctx);
    syncHookConfig(ctx);
    // Test-only API.
    return {
      _test: {
        stores: stores.stores,
        tree,
        decorations,
        statusBar,
        position,
        chatBar,
        lifecycle,
        createDiffSettings: (windowId: string, now: () => number, state: vscode.Memento = ctx.globalState) =>
          new DiffSettings(state, windowId, now),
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
