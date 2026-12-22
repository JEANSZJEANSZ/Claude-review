import * as assert from 'assert';
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { writeState } from '../../src/hook/state';
import { turnIdOf } from '../../src/shared/history';
import { statePath, storageDirFor } from '../../src/shared/paths';
import { retryTransient } from '../../src/shared/retry';

/** Every file of the history tests is in this folder of the workspace folder, so that no other test sees one. */
export const DIR = 'history-it';

export async function testApi(): Promise<any> {
  const ext = vscode.extensions.getExtension('MarqoChocolate.claude-review')!;
  return (await ext.activate())._test;
}

export async function waitFor(what: string, predicate: () => boolean | Promise<boolean>, timeoutMs = 30_000): Promise<void> {
  const end = Date.now() + timeoutMs * (process.env.CI ? 2 : 1);
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

export const folderOf = (index: number): vscode.WorkspaceFolder => vscode.workspace.workspaceFolders![index];
export const storageOf = (folder: vscode.WorkspaceFolder): string => storageDirFor(folder.uri.fsPath, process.env);
export const absOf = (folder: vscode.WorkspaceFolder, name: string): string => path.join(folder.uri.fsPath, DIR, name);

export function put(folder: vscode.WorkspaceFolder, name: string, data: string | Buffer): void {
  fs.mkdirSync(path.dirname(absOf(folder, name)), { recursive: true });
  fs.writeFileSync(absOf(folder, name), data);
}

/** The bytes of a file, one character each; null when there is no file. */
export function get(folder: vscode.WorkspaceFolder, name: string): string | null {
  return fs.existsSync(absOf(folder, name)) ? fs.readFileSync(absOf(folder, name), 'latin1') : null;
}

export const getAll = (folder: vscode.WorkspaceFolder, names: string[]): Record<string, string | null> => Object.fromEntries(names.map((n) => [n, get(folder, n)]));

/** One Claude session in a folder. It runs the built hook in its own process, as Claude Code does. */
export class Claude {
  private calls = 0;

  constructor(
    readonly folder: vscode.WorkspaceFolder,
    readonly session: string,
  ) {}

  private async hook(event: string, input: object = {}): Promise<void> {
    const js = path.join(vscode.extensions.getExtension('MarqoChocolate.claude-review')!.extensionPath, 'dist', 'hook.js');
    await new Promise<void>((resolve, reject) => {
      const child = spawn('node', [js, '--claude-review', event], {
        env: { ...process.env, CLAUDE_PROJECT_DIR: this.folder.uri.fsPath },
        stdio: ['pipe', 'ignore', 'pipe'],
        windowsHide: true,
      });
      let stderr = '';
      child.stderr.on('data', (d) => (stderr += d));
      child.on('error', reject);
      child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`the ${event} hook ended with ${code}: ${stderr}`))));
      child.stdin.end(JSON.stringify({ session_id: this.session, cwd: this.folder.uri.fsPath, hook_event_name: event, ...input }));
    });
  }

  /** Returns the id of the prompt in the history. */
  async prompt(text: string): Promise<string> {
    await this.hook('UserPromptSubmit', { prompt: text });
    const turn = JSON.parse(fs.readFileSync(statePath(storageOf(this.folder)), 'utf8')).turns?.[this.session];
    assert.ok(turn?.open, 'the hook has recorded the prompt');
    return turnIdOf(turn.startedAt, this.session);
  }

  /** The Write tool, on a file of this folder or of `folder`. */
  async write(name: string, data: string | Buffer, folder = this.folder): Promise<void> {
    const call = { tool_name: 'Write', tool_use_id: `call-${++this.calls}`, tool_input: { file_path: absOf(folder, name) } };
    await this.hook('PreToolUse', call);
    put(folder, name, data);
    await this.hook('PostToolUse', call);
  }

  /** The Bash tool: the hook is not told which files `run` changes. */
  async shell(run: () => void): Promise<void> {
    const call = { tool_name: 'Bash', tool_use_id: `call-${++this.calls}`, tool_input: { command: 'a command' } };
    await this.hook('PreToolUse', call);
    run();
    await this.hook('PostToolUse', call);
  }

  /** Ends the turn, then waits until the extension shows `turnId` as finished in each of `folders`. */
  async stop(turnId: string, folders = [this.folder]): Promise<void> {
    await this.hook('Stop');
    const api = await testApi();
    await waitFor('the prompt is finished in the history', async () => {
      for (const s of api.stores.values()) await s.refresh();
      return (
        [...api.stores.values()].every((s: any) => !s.running) &&
        folders.every((f) => api.history.entries(f).some((e: any) => e.record.turnId === turnId && e.record.endedAt !== undefined))
      );
    });
  }
}

export interface Question {
  message: string;
  detail: string;
  buttons: string[];
}

/** Stands in for the user: records every message and answers the modal questions. */
export class Dialogs {
  questions: Question[] = [];
  notes: string[] = [];
  errors: string[] = [];
  /** The answer to a modal question; undefined: Cancel. */
  answer: (q: Question) => string | undefined | Promise<string | undefined> = () => undefined;
  /** The button to press on the next notification that has it. */
  press: string | undefined;
  private real: Record<string, unknown> | undefined;

  install(): void {
    const w = vscode.window as any;
    this.questions = [];
    this.notes = [];
    this.errors = [];
    this.answer = () => undefined;
    this.press = undefined;
    this.real = { showInformationMessage: w.showInformationMessage, showWarningMessage: w.showWarningMessage, showErrorMessage: w.showErrorMessage, showQuickPick: w.showQuickPick };
    const show = async (message: string, ...rest: any[]): Promise<string | undefined> => {
      const opts = rest[0] && typeof rest[0] === 'object' ? rest.shift() : undefined;
      if (opts?.modal) {
        const q = { message, detail: opts.detail ?? '', buttons: rest };
        this.questions.push(q);
        return this.answer(q);
      }
      this.notes.push(message);
      if (!this.press || !rest.includes(this.press)) return undefined;
      const pressed = this.press;
      this.press = undefined;
      return pressed;
    };
    w.showInformationMessage = show;
    w.showWarningMessage = show;
    w.showErrorMessage = async (message: string) => void this.errors.push(message);
    w.showQuickPick = async () => void this.errors.push('an unexpected list was shown');
  }

  uninstall(): void {
    if (this.real) Object.assign(vscode.window, this.real);
    this.real = undefined;
  }
}

const refOf = (folder: vscode.WorkspaceFolder, turnId: string) => ({ folderKey: folder.uri.toString(), turnId });

/** Press Restore (or Undo restore) of an entry, as the Review tab does. */
export const restore = (folder: vscode.WorkspaceFolder, turnId: string) => vscode.commands.executeCommand('claudeReview.restoreCheckpoint', refOf(folder, turnId));
export const showChanges = (folder: vscode.WorkspaceFolder, turnId: string) => vscode.commands.executeCommand('claudeReview.showCheckpoint', refOf(folder, turnId));

/** The ids of the restores in the history, newest first. */
export async function restoresOf(folder: vscode.WorkspaceFolder): Promise<string[]> {
  const api = await testApi();
  await api.history.reload();
  return api.history
    .entries(folder)
    .filter((e: any) => e.record.kind === 'restore')
    .map((e: any) => e.record.turnId);
}

/** The names of the files that wait for review in a folder. */
export async function pendingOf(folder: vscode.WorkspaceFolder): Promise<string[]> {
  const store = (await testApi()).stores.get(folder.uri.toString());
  await store.refresh();
  return store.files.map((f: any) => f.relPath.replace(`${DIR}/`, ''));
}

async function removeAll(target: string): Promise<void> {
  await retryTransient(() => fs.promises.rm(target, { recursive: true, force: true }), 10, 100);
}

/** No files of these tests, nothing pending, no history, nothing running: in every open folder. */
async function clean(): Promise<void> {
  // A document with unsaved text would ask before it closes.
  for (const doc of vscode.workspace.textDocuments) if (doc.isDirty && doc.uri.scheme === 'file') await doc.save();
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  const api = await testApi();
  for (const folder of vscode.workspace.workspaceFolders!) {
    const dir = storageOf(folder);
    const baselines = path.join(dir, 'baselines'); // the folder itself is watched and stays
    for (const name of fs.existsSync(baselines) ? fs.readdirSync(baselines) : []) await removeAll(path.join(baselines, name));
    for (const name of ['history', 'changed-by', 'user-saves.json']) await removeAll(path.join(dir, name));
    await removeAll(path.join(folder.uri.fsPath, DIR));
    await writeState(dir, false);
  }
  await waitFor('the extension sees the clean folders', async () => {
    for (const s of api.stores.values()) await s.refresh();
    await api.history.reload();
    return (
      [...api.stores.values()].every((s: any) => !s.running && s.files.length === 0) &&
      vscode.workspace.workspaceFolders!.every((f) => api.history.entries(f).length === 0)
    );
  });
}

/** Registers what every history suite needs before and after its tests. Call it inside `suite`. */
export function useHistory(): Dialogs {
  const dialogs = new Dialogs();

  suiteSetup(() => {
    const real = (p: string) => fs.realpathSync(p).toLowerCase();
    const home = process.env.CLAUDE_REVIEW_HOME;
    assert.ok(home && real(home).startsWith(real(os.tmpdir())), 'CLAUDE_REVIEW_HOME must be a temp dir');
    for (const f of vscode.workspace.workspaceFolders!) assert.ok(real(f.uri.fsPath).startsWith(real(os.tmpdir())), 'workspace must be under tmpdir');
  });

  setup(async () => {
    await clean();
    dialogs.install();
  });

  teardown(async function () {
    dialogs.uninstall();
    if (this.currentTest?.state === 'failed') {
      console.log(JSON.stringify({ questions: dialogs.questions, notes: dialogs.notes, errors: dialogs.errors }, null, 2));
      for (const folder of vscode.workspace.workspaceFolders!) {
        const log = path.join(storageOf(folder), 'hook.log');
        if (fs.existsSync(log)) console.log(`hook.log of ${folder.name}:\n${fs.readFileSync(log, 'utf8').split('\n').slice(-30).join('\n')}`);
      }
    }
    await clean();
  });

  suiteTeardown(async () => {
    // What the shell calls left in the storage: no other test makes it, so none should find it.
    for (const folder of vscode.workspace.workspaceFolders!) {
      for (const name of ['shadow.git', 'shadow-nested', 'shadow-gaps.json', 'shadow-gc.stamp']) await removeAll(path.join(storageOf(folder), name));
    }
  });

  return dialogs;
}
