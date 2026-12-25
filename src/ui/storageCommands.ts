import * as fs from 'node:fs';
import * as vscode from 'vscode';
import { MSG_NEWER_DATA } from '../shared/record';
import { storageDirFor, storageRoot } from '../shared/paths';
import { isEnabled, parseSettings } from '../install/settings';
import { forgetDisabled } from '../install/oldCopy';
import { knownProjects, removeHooksEverywhere } from '../install/removeAll';
import { normPath, readCreated, readText, settingsFilePath } from '../install/settingsFile';
import { MSG_MISSING_HINT, COMPACT_BUDGET_MS, MSG_RUNNING, approveHistoryDelete, compactStorage, deleteStorage, formatRow, historyText, listStorage, planDisable, pruneDue, pruneStorage, type StorageEntry } from '../store/storageAdmin';
import { listTurns, type HistorySize } from '../store/history';
import { noLinks } from './noLinks';
import type { StoreSet } from './stores';

export const LAST_PRUNE_KEY = 'claudeReview.lastPruneAt';
/** Time budget for Remove Hooks From All Folders; folders not reached in time are counted and left alone. */
const REMOVE_ALL_BUDGET_MS = 30_000;

function logError(out: vscode.OutputChannel, what: string, e: unknown): void {
  try {
    out.appendLine(`${what}: ${e instanceof Error ? e.message : String(e)}`);
  } catch {
    // nothing more to do
  }
}

/** Run one prune with an already-read `pruneDays` and stamp the last-run time. Never throws. */
async function pruneAndStamp(pruneDays: number, memento: vscode.Memento, out: vscode.OutputChannel, now: () => number): Promise<void> {
  const r = await pruneStorage({ pruneDays, now: now(), log: (m) => out.appendLine(m) });
  try {
    await memento.update(LAST_PRUNE_KEY, now());
  } catch (e) {
    logError(out, 'prune: could not store the last-run time', e);
  }
  try {
    out.appendLine(`prune: done, ${r.deleted.length} deleted, ${r.swept.length} leftovers removed, ${r.skipped.length} skipped`);
  } catch {
    // nothing more to do
  }
}

/**
 * Days after which unused history is deleted. From the user settings only: a downloaded project's own settings must not
 * delete the history of other projects.
 */
function pruneDaysSetting(): number {
  const set = vscode.workspace.getConfiguration('claudeReview').inspect<number>('storage.pruneDays');
  return set?.globalValue ?? set?.defaultValue ?? 30;
}

/** Run auto-prune now, ignoring the daily schedule but honoring `pruneDays`. Never throws. */
export async function runPruneNow(memento: vscode.Memento, out: vscode.OutputChannel, now: () => number = Date.now): Promise<void> {
  try {
    const pruneDays = pruneDaysSetting();
    if (!(pruneDays > 0)) return;
    await pruneAndStamp(pruneDays, memento, out, now);
  } catch (e) {
    logError(out, 'prune error', e);
  }
}

/** Auto-prune at most once a day. Meant to be called as `void runPruneIfDue(...)` on activation; never throws. */
export async function runPruneIfDue(memento: vscode.Memento, out: vscode.OutputChannel, now: () => number = Date.now): Promise<void> {
  try {
    const pruneDays = pruneDaysSetting();
    if (!(pruneDays > 0)) return;
    if (!pruneDue(memento.get<number>(LAST_PRUNE_KEY), now())) return;
    await pruneAndStamp(pruneDays, memento, out, now);
  } catch (e) {
    logError(out, 'prune error', e);
  }
}

export type DisableAnswer = 'Delete' | 'Keep data' | 'Cancel';

type DisablePrompt = (pending: number, history: HistorySize) => Promise<DisableAnswer | undefined>;
let disablePrompt: DisablePrompt | undefined;
/** Test seam: replace the Disable modal. */
export function setDisablePromptForTests(fn: DisablePrompt | undefined): void {
  disablePrompt = fn;
}

/** 'Keep data' turns the review off and keeps everything that is stored, history included. */
async function askDisable(n: number, history: HistorySize, folder: string): Promise<DisableAnswer | undefined> {
  if (disablePrompt) return disablePrompt(n, history);
  const stored = historyText(history);
  let question = `Disable and delete ${n} pending changes' Undo data?`;
  if (stored && n === 0) question = `${folder} has the history of ${stored}. Disable and delete it?`;
  else if (stored) question += ` ${folder} also has the history of ${stored}, which is deleted too.`;
  const a = await vscode.window.showWarningMessage(question, { modal: true }, 'Delete', 'Keep data');
  return a === 'Delete' || a === 'Keep data' ? a : 'Cancel'; // a dismissed modal is Cancel
}

/**
 * Decide, per folder, what Disable does with its storage. `proceed`: folders whose hooks are to be removed;
 * `deleteFor`: the subset whose storage is deleted after that; `confirmed`: the subset of that where the user agreed to
 * delete pending copies (elsewhere nothing was pending, so nobody was asked). A folder in none is left exactly as it was
 * (Cancel, or Claude is running there; with several folders the message names those).
 * `_set` is part of the agreed signature; the decision reads the disk.
 */
export async function confirmDisableStorage(
  folders: readonly vscode.WorkspaceFolder[],
  _set: StoreSet,
): Promise<{ proceed: vscode.WorkspaceFolder[]; deleteFor: vscode.WorkspaceFolder[]; confirmed: vscode.WorkspaceFolder[] }> {
  const proceed: vscode.WorkspaceFolder[] = [];
  const deleteFor: vscode.WorkspaceFolder[] = [];
  const confirmed: vscode.WorkspaceFolder[] = [];
  const refused: string[] = [];
  const unreadable: string[] = [];
  for (const folder of folders) {
    const dir = storageDirFor(folder.uri.fsPath);
    approveHistoryDelete(dir, undefined);
    const plan = await planDisable(dir);
    if (plan.kind === 'refuse') {
      if (plan.reason === 'unreadable') unreadable.push(folder.name);
      else refused.push(`${folder.name} (${refusalReason(plan.reason)})`);
    } else if (plan.kind === 'delete') {
      proceed.push(folder);
      deleteFor.push(folder);
    } else {
      // The entries there are now are the ones the question is about.
      const asked = await listTurns(dir).catch(() => undefined);
      if (!asked) {
        unreadable.push(folder.name);
        continue;
      }
      const answer = await askDisable(plan.pending, plan.history, folders.length === 1 ? 'This folder' : folder.name);
      if (answer === 'Delete') {
        proceed.push(folder);
        deleteFor.push(folder);
        approveHistoryDelete(dir, asked.map((t) => t.record.turnId));
        // Only a folder with changes the user was told about may lose changes.
        if (plan.pending > 0) confirmed.push(folder);
      } else if (answer === 'Keep data') proceed.push(folder);
    }
  }
  if (refused.length > 0) {
    // "this folder" is only clear when there is one. The other text is the one Disable uses for a turn that starts later.
    void vscode.window.showInformationMessage(
      folders.length === 1 ? MSG_RUNNING : noLinks(`Claude Reviewer: not disabled in ${refused.join('; ')}. Try again when Claude has finished.`),
    );
  }
  if (unreadable.length > 0) {
    void vscode.window.showWarningMessage(noLinks(`Claude Reviewer: not disabled in ${unreadable.join(', ')}. The saved changes there could not be read, so nothing was removed. Try again.`));
  }
  return { proceed, deleteFor, confirmed };
}

export { formatRow };

export interface CleanUpDecision {
  action: 'Delete' | 'Compact';
  /** Storage folder paths (`StorageEntry.dir`). */
  picks: string[];
  /** The extra confirmation for pending or open folders was already given. */
  confirmPending?: boolean;
}

let cleanUpStub: ((rows: StorageEntry[]) => Promise<CleanUpDecision | undefined>) | undefined;
/** Test seam: replace the QuickPick steps. The extra confirmation for pending or open folders is still asked unless `confirmPending` is set. */
export function setCleanUpForTests(fn: ((rows: StorageEntry[]) => Promise<CleanUpDecision | undefined>) | undefined): void {
  cleanUpStub = fn;
}

interface RowItem extends vscode.QuickPickItem {
  entry: StorageEntry;
}

async function pickRows(rows: StorageEntry[]): Promise<CleanUpDecision | undefined> {
  if (cleanUpStub) return cleanUpStub(rows);
  const now = Date.now();
  const items: RowItem[] = rows.map((entry) => ({ ...formatRow(entry, now), entry }));
  const picked = await vscode.window.showQuickPick(items, {
    canPickMany: true,
    title: 'Claude Reviewer: Clean Up Storage',
    placeHolder: `Pick folders. ${MSG_MISSING_HINT}`,
    matchOnDetail: true,
  });
  if (!picked || picked.length === 0) return undefined;
  const action = await vscode.window.showQuickPick(['Delete', 'Compact'], { title: `${picked.length} folder${picked.length === 1 ? '' : 's'} picked` });
  if (action !== 'Delete' && action !== 'Compact') return undefined;
  return { action, picks: picked.map((p) => p.entry.dir) };
}

const nameOf = (e: StorageEntry): string => e.projectDir ?? e.id;

function refusalText(e: StorageEntry, reason: string): string {
  switch (reason) {
    case 'running':
    case 'locked':
      return `${nameOf(e)}: ${MSG_RUNNING}`;
    case 'busy-state':
      return `${nameOf(e)}: Claude was interrupted here and its state still points at saved trees (or cannot be read); not compacted. Send a new prompt or run Unlock, then try again.`;
    case 'no-git':
      return `${nameOf(e)}: git was not found on the PATH; not compacted.`;
    case 'pending':
      return `${nameOf(e)}: has pending changes, kept.`;
    case 'history':
      return `${nameOf(e)}: has history from a new prompt, kept. Run Clean Up Storage again.`;
    case 'newer':
      return `${nameOf(e)}: ${MSG_NEWER_DATA}`;
    case 'open':
      return `${nameOf(e)}: open in a window, kept.`;
    default:
      return `${nameOf(e)}: could not be changed (${reason}).`;
  }
}

async function askExtra(rows: StorageEntry[]): Promise<boolean> {
  const lines = rows.map((e) => {
    const stored = historyText(e.history);
    return `${nameOf(e)} (${[e.pending > 0 ? `${e.pending} pending change${e.pending === 1 ? '' : 's'}` : '', stored ? `history of ${stored}` : '', e.open ? 'open in a window' : ''].filter(Boolean).join(', ')})`;
  });
  const history = rows.some((e) => historyText(e.history));
  const a = await vscode.window.showWarningMessage(
    `Delete the Undo data of ${rows.length} folder${rows.length === 1 ? '' : 's'} with pending changes${history ? ', history' : ''} or open in a window?${history ? ' The history is deleted too.' : ''} This cannot be undone.\n${lines.join('\n')}`,
    { modal: true },
    'Delete',
  );
  return a === 'Delete';
}

/** The whole Clean Up flow; exported for tests (the command wraps it). */
export async function runCleanUp(set: StoreSet, out: vscode.OutputChannel, onDeleted: ((f: vscode.WorkspaceFolder) => void) | undefined,
  folders: readonly vscode.WorkspaceFolder[] = vscode.workspace.workspaceFolders ?? [],
): Promise<void> {
  const rows = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Claude Reviewer: measuring storage folders...' }, () => listStorage());
  if (rows.length === 0) {
    void vscode.window.showInformationMessage('No Claude Reviewer storage folders found.');
    return;
  }
  const decision = await pickRows(rows);
  if (!decision || decision.picks.length === 0) return;
  const byDir = new Map(rows.map((e) => [e.dir, e]));
  const picks = decision.picks.map((d) => byDir.get(d)).filter((e): e is StorageEntry => e !== undefined);
  const refused: string[] = [];

  if (decision.action === 'Compact') {
    let repos = 0;
    let skipped = 0;
    const deadline = Date.now() + COMPACT_BUDGET_MS; // one budget for the whole run; the lock is held per folder only
    for (const e of picks) {
      const r = await compactStorage(e.dir, { deadline });
      if (!r.ok) {
        refused.push(refusalText(e, r.reason));
        continue;
      }
      repos += r.repos;
      if (r.stopped) {
        // A turn started during the run: the rest of this folder was not touched.
        refused.push(r.stopped === 'locked' ? `${nameOf(e)}: stopped, the folder is in use; ${r.skipped} repo${r.skipped === 1 ? '' : 's'} not compacted.` : `${refusalText(e, r.stopped)} Stopped; ${r.skipped} repo${r.skipped === 1 ? '' : 's'} not compacted.`);
      } else skipped += r.skipped;
      for (const f of r.failed) {
        refused.push(`${nameOf(e)}: ${f.repo} was not compacted: ${f.message}`);
        logError(out, `compact ${e.id}: ${f.repo}`, new Error(f.message));
      }
    }
    if (skipped > 0) refused.push(`Time budget used up: ${skipped} repo${skipped === 1 ? '' : 's'} not compacted. Run Compact again for the rest.`);
    if (refused.length > 0) void vscode.window.showWarningMessage(noLinks(refused.join('\n')));
    void vscode.window.showInformationMessage(`Compacted ${repos} repo${repos === 1 ? '' : 's'}`);
    return;
  }

  // Delete. Folders with pending changes or history, and open ones, need one more answer; a refusal there skips only those folders.
  const risky = picks.filter((e) => e.pending > 0 || e.open || historyText(e.history));
  const allowed = new Set<string>();
  if (risky.length > 0 && (decision.confirmPending === true || (await askExtra(risky)))) for (const e of risky) allowed.add(e.dir);
  let count = 0;
  let bytes = 0;
  for (const e of picks) {
    const isRisky = risky.includes(e);
    if (isRisky && !allowed.has(e.dir)) continue;
    // Each allowance only for what the user was shown and confirmed for this row (a row that became pending or open since is refused); deleteStorage still re-checks running and the lock under the lock.
    const r = await deleteStorage(e.dir, { allowPending: isRisky && e.pending > 0, allowHistory: isRisky && historyText(e.history) !== '', allowOpen: isRisky && e.open });
    if (!r.ok) {
      refused.push(refusalText(e, r.reason));
      continue;
    }
    count++;
    bytes += e.sizeBytes;
    for (const f of folders) {
      if (storageDirFor(f.uri.fsPath).toLowerCase() === e.dir.toLowerCase()) {
        try {
          if (set.storeFor(f)) onDeleted?.(f); // no live store: nothing to re-arm, and config.json would re-create the folder
          set.resetFolder(f);
        } catch (err) {
          logError(out, 'clean up: reset failed', err);
        }
      }
    }
  }
  if (refused.length > 0) void vscode.window.showWarningMessage(noLinks(refused.join('\n')));
  if (count > 0 || refused.length === 0) void vscode.window.showInformationMessage(`Deleted ${count} folder${count === 1 ? '' : 's'} (${(bytes / 1048576).toFixed(1)} MB)`);
}

/** Test seam: replace the Remove Hooks From All Folders modal. */
let removeAllConfirm: ((n: number) => Promise<'Remove' | 'Cancel' | undefined>) | undefined;
export function setRemoveAllConfirmForTests(fn: ((n: number) => Promise<'Remove' | 'Cancel' | undefined>) | undefined): void {
  removeAllConfirm = fn;
}

/** Test seam: replace the running check (Disable's planDisable), e.g. to make it throw. */
let planCheck: ((storageDir: string) => ReturnType<typeof planDisable>) | undefined;
export function setPlanCheckForTests(fn: ((storageDir: string) => ReturnType<typeof planDisable>) | undefined): void {
  planCheck = fn;
}

const refusalReason = (reason: 'running' | 'locked'): string => (reason === 'running' ? 'Claude is running' : 'storage is busy');

/**
 * Why a folder must be left alone, or undefined. Fails closed: a check that throws keeps the folder. It is about the hooks:
 * copies that cannot be listed are no reason here, because `deleteStorage` refuses them itself.
 */
export async function refusalOf(dir: string): Promise<string | undefined> {
  try {
    const plan = await (planCheck ? planCheck(storageDirFor(dir)) : planDisable(storageDirFor(dir)));
    if (plan.kind !== 'refuse' || plan.reason === 'unreadable') return undefined;
    return refusalReason(plan.reason);
  } catch (e) {
    return `could not check whether Claude is running, left alone (${e instanceof Error ? e.message : String(e)})`;
  }
}

/**
 * Remove Hooks From All Folders. Never throws. Stored Undo data is never touched.
 * `budgetMs` bounds the walk over the folders; the default is the command's budget (tests pass 0 to hit it).
 */
export async function runRemoveAllHooks(out: vscode.OutputChannel, budgetMs: number = REMOVE_ALL_BUDGET_MS): Promise<void> {
  try {
    const root = storageRoot();
    // Enabled folders, plus any folder whose settings file cannot be read or parsed, so that failure is reported.
    const candidates = knownProjects(root).filter((dir) => {
      try {
        const text = readText(settingsFilePath(dir));
        return text !== undefined && isEnabled(parseSettings(text));
      } catch {
        return true;
      }
    });
    // Like Disable: a folder where Claude is running (or whose storage is locked) is left alone and named.
    const skipped: { projectDir: string; reason: string }[] = [];
    let folders: string[] = [];
    for (const dir of candidates) {
      const why = await refusalOf(dir);
      if (why) skipped.push({ projectDir: dir, reason: why });
      else folders.push(dir);
    }
    if (folders.length === 0 && skipped.length === 0) {
      void vscode.window.showInformationMessage('No folders with Claude Reviewer hooks were found.');
      return;
    }
    if (folders.length === 0) {
      void vscode.window.showWarningMessage(noLinks(`Claude Reviewer: no hooks removed. ${skipped.map((s) => `${s.projectDir} (${s.reason})`).join('; ')}.`));
      return;
    }
    const answer = removeAllConfirm
      ? await removeAllConfirm(folders.length)
      : await vscode.window.showWarningMessage(
          `Remove Claude Reviewer hooks from all ${folders.length} folders? Stored Undo data stays.`,
          { modal: true },
          'Remove',
          'Cancel',
        );
    if (answer !== 'Remove') return;

    // The modal can wait a long time: check again per folder, so a turn that started meanwhile keeps its hooks.
    const kept: string[] = [];
    for (const dir of folders) {
      const why = await refusalOf(dir);
      if (why) skipped.push({ projectDir: dir, reason: why });
      else kept.push(dir);
    }
    folders = kept;
    const r = await removeHooksEverywhere({ root, projects: folders, deadlineMs: budgetMs, log: (m) => out.appendLine(m) });
    skipped.push(...r.skipped);
    // A cleaned folder whose record is still present and whose settings file is left as `{}` means the record update failed.
    const staleRecord = r.cleaned.filter((dir) => {
      const file = settingsFilePath(dir);
      if (!(normPath(file) in readCreated(root))) return false;
      try {
        return fs.existsSync(file) && JSON.stringify(parseSettings(readText(file) ?? '')) === '{}';
      } catch {
        return false;
      }
    });
    const parts = [
      r.cleaned.length === 0
        ? 'Claude Reviewer: no hooks removed. Stored Undo data was kept.'
        : `Claude Reviewer: hooks removed from ${r.cleaned.length} folder${r.cleaned.length === 1 ? '' : 's'}. Stored Undo data was kept.`,
    ];
    if (skipped.length > 0) parts.push(`${skipped.length} skipped: ${skipped.map((s) => `${s.projectDir} (${s.reason})`).join('; ')}.`);
    if (r.timedOut > 0) parts.push(`${r.timedOut} not reached in time; run the command again.`);
    if (staleRecord.length > 0) {
      parts.push(`A settings file may be left as {} because Claude Reviewer could not update its record of created files: ${staleRecord.join('; ')}.`);
    }
    for (const line of parts.slice(1)) out.appendLine(line);
    const text = parts.join(' ');
    if (parts.length > 1) void vscode.window.showWarningMessage(text);
    else void vscode.window.showInformationMessage(text);
  } catch (e) {
    logError(out, 'remove hooks error', e);
    void vscode.window.showErrorMessage(noLinks(`Remove Hooks From All Folders failed: ${e instanceof Error ? e.message : String(e)}`));
  }
}

/**
 * Registers `claudeReview.cleanUpStorage` and `claudeReview.removeAllHooks`. `onDeleted` runs for each deleted folder open in this window, before the store
 * is reset (the extension passes the notice watcher's reset and the hook config rewrite, like Disable does).
 */
export function registerStorageCommands(
  ctx: vscode.ExtensionContext,
  set: StoreSet,
  out: vscode.OutputChannel,
  onDeleted?: (folder: vscode.WorkspaceFolder) => void,
): void {
  ctx.subscriptions.push(
    vscode.commands.registerCommand('claudeReview.cleanUpStorage', async () => {
      try {
        await runCleanUp(set, out, onDeleted);
      } catch (e) {
        logError(out, 'clean up error', e);
        void vscode.window.showErrorMessage(noLinks(`Clean Up Storage failed: ${e instanceof Error ? e.message : String(e)}`));
      }
    }),
    vscode.commands.registerCommand('claudeReview.removeAllHooks', async () => {
      await runRemoveAllHooks(out);
      await forgetDisabled(ctx.globalState);
    }),
  );
}
