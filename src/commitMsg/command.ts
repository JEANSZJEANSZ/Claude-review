// VS Code wiring for "Generate Commit Message with Claude": finds the git
// repository, runs the pipeline with progress and cancel, and fills the
// repository's commit input box. It never commits, and never uses a shell.
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { storageRoot } from '../shared/paths';
import type { StoreSet } from '../ui/stores';
import { findClaude, NOT_FOUND } from './claudeCli';
import { generateMessage, NO_CHANGES, type GenerateResult } from './generate';
import { pickRepo } from './pickRepo';

export { pickRepo } from './pickRepo';

export const COMMAND_ID = 'claudeReview.generateCommitMessage';
export const GIT_UNAVAILABLE = 'Git extension is not available.';
export const NO_REPO = 'No git repository is open.';
export const CONFIRM_REPLACE = 'Replace the current commit message?';
const REPLACE = 'Replace';
const KEEP_MINE = 'Keep mine';

/** The parts of the `vscode.git` API (v1) used here. */
export interface GitRepository {
  readonly rootUri: vscode.Uri;
  readonly inputBox: { value: string };
}
export interface GitApi {
  readonly repositories: GitRepository[];
  readonly onDidOpenRepository: vscode.Event<GitRepository>;
  readonly onDidCloseRepository: vscode.Event<GitRepository>;
}

export type Generator = (
  repoRoot: string,
  opts: { model: string; withBody: boolean; cwd: string; signal: AbortSignal },
) => Promise<GenerateResult | { error: string }>;

type Confirm = () => Promise<string | undefined>;

let generator: Generator = generateWithCli;
let confirm: Confirm = () =>
  Promise.resolve(vscode.window.showWarningMessage(CONFIRM_REPLACE, { modal: true }, REPLACE, KEEP_MINE));

const defaultGenerator = generator;
const defaultConfirm = confirm;

/**
 * Test hook: replace the pipeline (no CLI is looked up or run) and, optionally, the
 * "Replace the current commit message?" answer. Call with no arguments to restore both.
 */
export function __setGenerateForTests(g?: Generator, answer?: 'Replace' | 'Keep mine'): void {
  generator = g ?? defaultGenerator;
  confirm = g && answer !== undefined ? () => Promise.resolve(answer) : defaultConfirm;
}

/** `name` in a PATH folder, or undefined. No shell, no `where`/`which` process. */
export function whichOnPath(name: string): string | undefined {
  for (const entry of (process.env.PATH ?? '').split(path.delimiter)) {
    // Windows PATH entries may be quoted ("C:\Program Files\x"); empty entries are skipped.
    const dir = entry.replace(/^"|"$/g, '');
    if (!dir) continue;
    const candidate = path.join(dir, name);
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // not here
    }
  }
  return undefined;
}

function readText(p: string): string | undefined {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch {
    return undefined;
  }
}

/** The real pipeline: find the Claude Code CLI, then run generateMessage. */
function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** The error for a non-empty claudePath setting that does not name a runnable CLI. */
export function badClaudePathError(setting: string): string {
  return `claudeReview.commitMessage.claudePath points to "${setting}", which is not a runnable Claude Code CLI.`;
}

/** The real pipeline: find the Claude Code CLI, then run generateMessage. */
export async function generateWithCli(repoRoot: string, opts: Parameters<Generator>[1]): Promise<GenerateResult | { error: string }> {
  // `claudePath` has machine scope, so a workspace's settings cannot set it.
  const setting = (vscode.workspace.getConfiguration('claudeReview.commitMessage').get<string>('claudePath', '') ?? '').trim();
  const bin = findClaude({
    setting,
    extensionPaths: vscode.extensions.all.filter((e) => e.id.toLowerCase() === 'anthropic.claude-code').map((e) => e.extensionPath),
    platform: process.platform,
    exists: (p) => fs.existsSync(p),
    which: whichOnPath,
    readFile: readText,
  });
  if (setting && (!bin || !isFile(setting))) return { error: badClaudePathError(setting) };
  if (!bin) return { error: NOT_FOUND };
  return generateMessage(repoRoot, { bin, ...opts });
}

/** The git API when the git extension is already active; undefined otherwise (no activation). */
function gitApiNow(): GitApi | undefined {
  const ext = vscode.extensions.getExtension<{ getAPI(v: 1): GitApi }>('vscode.git');
  if (!ext?.isActive) return undefined;
  try {
    return ext.exports?.getAPI(1);
  } catch {
    return undefined;
  }
}

/** The git API, activating the git extension if needed; undefined when it is missing or disabled. */
export async function getGitApi(): Promise<GitApi | undefined> {
  const ext = vscode.extensions.getExtension<{ getAPI(v: 1): GitApi }>('vscode.git');
  if (!ext) return undefined;
  try {
    const exports = ext.isActive ? ext.exports : await ext.activate();
    return exports?.getAPI(1);
  } catch {
    return undefined;
  }
}

/** True when the git API has at least one repository (the Review tab's Commit message button). */
export function hasGitRepository(): boolean {
  return (gitApiNow()?.repositories.length ?? 0) > 0;
}

/** Calls onChange whenever git opens or closes a repository. */
export function watchGitRepositories(onChange: () => void): vscode.Disposable {
  const subs: vscode.Disposable[] = [];
  let disposed = false;
  void getGitApi().then((api) => {
    if (!api || disposed) return;
    subs.push(api.onDidOpenRepository(onChange), api.onDidCloseRepository(onChange));
    onChange();
  });
  return new vscode.Disposable(() => {
    disposed = true;
    for (const s of subs) s.dispose();
  });
}

/** The SCM title menu passes the SourceControl, whose `rootUri` is its repo. */
function scmRoot(arg: unknown): vscode.Uri | undefined {
  const root = (arg as { rootUri?: unknown } | undefined)?.rootUri;
  return root instanceof vscode.Uri ? root : undefined;
}

async function chooseRepo(api: GitApi, set: StoreSet, arg: unknown): Promise<GitRepository | undefined> {
  const pendingFiles = set.pending().map((p) => path.join(p.folder.uri.fsPath, p.file.relPath));
  const picked = pickRepo(api.repositories, { fromScm: scmRoot(arg), pendingFiles });
  if (picked) return picked;
  const items = api.repositories.map((repo) => ({ label: path.basename(repo.rootUri.fsPath), description: repo.rootUri.fsPath, repo }));
  const choice = await vscode.window.showQuickPick(items, { placeHolder: 'Repository to write a commit message for' });
  return choice?.repo;
}

let busy = false;
/** Aborts the run in progress: what the notification's Cancel button does. */
let cancelCurrent: (() => void) | undefined;

/** Test hook: press Cancel on the running notification. False when nothing is running. */
export function __cancelForTests(): boolean {
  if (!cancelCurrent) return false;
  cancelCurrent();
  return true;
}

export async function runGenerateCommitMessage(set: StoreSet, out: vscode.OutputChannel, arg?: unknown): Promise<void> {
  // Not awaited: a toast's promise only settles when the user dismisses it.
  // Expected states (nothing to describe, no repository) are information, not failures.
  const showError = (error: string): void => {
    out.appendLine(`commit message: ${error}`);
    if (error === NO_CHANGES || error === NO_REPO) {
      void vscode.window.showInformationMessage(error);
      return;
    }
    void vscode.window.showErrorMessage(error, 'Show Log').then((pick) => {
      if (pick === 'Show Log') out.show(true);
    });
  };

  if (busy) {
    out.appendLine('commit message: already writing one; ignored the second request.');
    void vscode.window.showInformationMessage('Already writing a commit message.');
    return;
  }
  busy = true;
  try {
    const api = await getGitApi();
    if (!api) return showError(GIT_UNAVAILABLE);
    if (api.repositories.length === 0) return showError(NO_REPO);
    const repo = await chooseRepo(api, set, arg);
    if (!repo) return;

    const cfg = vscode.workspace.getConfiguration('claudeReview.commitMessage');
    const wanted = cfg.get<string>('model', 'haiku');
    const model = ['haiku', 'sonnet', 'opus'].includes(wanted) ? wanted : 'haiku';
    if (model !== wanted) out.appendLine(`commit message: unknown model "${wanted}"; using haiku.`);
    const withBody = cfg.get<boolean>('body', true);
    // An empty folder outside every workspace: project hooks and CLAUDE.md never load.
    const cwd = path.join(storageRoot(), 'commit-msg');
    fs.mkdirSync(cwd, { recursive: true });

    // SourceControl progress cannot show a Cancel button, so it only spins the SCM view. A
    // cancellable notification nested inside it (also visible from the Review tab) shares
    // one AbortController: cancelling it kills the CLI run.
    const abort = new AbortController();
    const cancel = (): void => abort.abort();
    cancelCurrent = cancel;
    const result = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.SourceControl, title: 'Writing commit message…' },
      () =>
        vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: 'Generating commit message with Claude…', cancellable: true },
          (_progress, token) => {
            token.onCancellationRequested(cancel);
            return generator(repo.rootUri.fsPath, { model, withBody, cwd, signal: abort.signal });
          },
        ),
    );
    if (abort.signal.aborted) {
      out.appendLine('commit message: cancelled.');
      return;
    }
    if ('error' in result) return showError(result.error);

    if (repo.inputBox.value.trim() !== '' && (await confirm()) !== REPLACE) {
      out.appendLine('commit message: kept the existing message.');
      return;
    }
    repo.inputBox.value = result.message;
    const cost = result.costUsd === null ? 'unknown' : `$${result.costUsd}`;
    out.appendLine(`commit message: ${repo.rootUri.fsPath} (model ${model}) retried=${result.retried} autoFixed=${result.autoFixed} cost=${cost}`);
  } catch (e) {
    showError(e instanceof Error ? e.message : String(e));
  } finally {
    busy = false;
    cancelCurrent = undefined;
  }
}

export function registerCommitMessage(ctx: vscode.ExtensionContext, set: StoreSet, out: vscode.OutputChannel): void {
  ctx.subscriptions.push(vscode.commands.registerCommand(COMMAND_ID, (arg?: unknown) => runGenerateCommitMessage(set, out, arg)));
}
