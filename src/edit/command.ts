// VS Code wiring for "Edit with Claude": sends the selection to Claude, saves a copy of the file for Undo, then applies
// the answer and saves, so that the change is reviewed like every other one. A copy of the user's work comes first at
// every step: when something is not as it was when the code was sent, nothing is applied.
import { promises as fsp, existsSync, readFileSync, statSync } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { findClaude, NOT_FOUND } from '../commitMsg/claudeCli';
import { badClaudePathError, whichOnPath } from '../commitMsg/command';
import { decodeTextBuffer } from '../core/text';
import { readState } from '../hook/state';
import { INLINE_EDIT_SESSION } from '../shared/keep';
import { storageDirFor, storageRoot, toRelPath } from '../shared/paths';
import { goesThroughLink, ReviewLockedError, type ReviewStore } from '../store/store';
import { MSG_LOCKED } from '../ui/commands';
import type { StoreSet } from '../ui/stores';
import { askInEditor, closeAskBox, registerAskBox } from './askBox';
import { editSelection, type InlineEditRequest, type InlineEditResult } from './inlineEdit';

const MAX_LINES = 400;
const MAX_CHARS = 40_000;
/** Lines sent along before and after the selection. */
const CONTEXT_LINES = 60;
/** And at most this much text on each side: a data file can have very long lines. */
const CONTEXT_CHARS = 20_000;

const BUSY = 'Claude is already editing. Wait for it, or press Cancel.';
const CHANGED = 'The file changed while Claude was working, so nothing was applied.';
const ENCODING = 'This file has an older text encoding that may not have every character of the answer, so nothing was applied.';
const COPY = 'Copy Answer';

export interface EditTarget {
  uri: vscode.Uri;
  range: vscode.Range;
  /** Given: no input box. */
  instruction?: string;
}

/** Asks Claude; replaced in tests. */
export type Editor = (req: InlineEditRequest, opts: { model: string; cwd: string; signal: AbortSignal }) => Promise<InlineEditResult>;

function readText(p: string): string | undefined {
  try {
    return readFileSync(p, 'utf8');
  } catch {
    return undefined;
  }
}

const editWithCli: Editor = async (req, opts) => {
  // The same setting as for commit messages: it has machine scope, so a workspace cannot set it.
  const setting = (vscode.workspace.getConfiguration('claudeReview.commitMessage').get<string>('claudePath', '') ?? '').trim();
  const bin = findClaude({
    setting,
    extensionPaths: vscode.extensions.all.filter((e) => e.id.toLowerCase() === 'anthropic.claude-code').map((e) => e.extensionPath),
    platform: process.platform,
    exists: (p) => existsSync(p),
    which: whichOnPath,
    readFile: readText,
  });
  if (setting && (!bin || !statSync(setting, { throwIfNoEntry: false })?.isFile())) return { error: badClaudePathError(setting) };
  if (!bin) return { error: NOT_FOUND };
  return editSelection(req, { bin, ...opts });
};

let editor: Editor = editWithCli;
let ask: typeof askInEditor = askInEditor;

/** Test hook: replace the call to Claude and, with `instruction`, the question box. No arguments: the real ones again. */
export function __setEditorForTests(fake?: Editor, instruction?: string): void {
  editor = fake ?? editWithCli;
  ask = fake && instruction !== undefined ? () => Promise.resolve(instruction) : askInEditor;
}

/** The edit in progress, from the question on. */
let current: Promise<void> | undefined;
/** Aborts the run in progress: what the notification's Cancel button does. */
let cancelCurrent: (() => void) | undefined;

/** Test hook: press Cancel on the running notification. False when nothing is running. */
export function __cancelEditForTests(): boolean {
  if (!cancelCurrent) return false;
  cancelCurrent();
  return true;
}

const lf = (s: string): string => s.replace(/\r\n?/g, '\n');
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

async function readDisk(file: string): Promise<Buffer | undefined> {
  try {
    return await fsp.readFile(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
}

/**
 * Whether the editor shows what the file holds. Not when it has not reloaded a change yet, or when it read the file in a
 * wrong encoding: saving would then damage lines that the edit does not touch.
 */
function showsFile(bytes: Buffer, text: string): boolean {
  const decoded = decodeTextBuffer(bytes);
  if (decoded) return lf(decoded.text.replace(/^\uFEFF/, '')) === lf(text);
  return !bytes.subarray(0, 8192).includes(0) && !text.includes('\uFFFD'); // another encoding the editor knows
}

/** Whether saving could turn a character of `text` into "?": only encodings other than UTF-8 and UTF-16 lack some. */
function mayLoseCharacters(bytes: Buffer, docText: string, text: string): boolean {
  if (decodeTextBuffer(bytes)) return false;
  const known = new Set(docText);
  return [...text].some((c) => c > '\x7F' && !known.has(c));
}

/** The answer in the document's line endings, ending like the selection: whole lines stay whole lines. */
function fitted(replacement: string, selection: string, eol: string): string {
  let text = lf(replacement);
  if (lf(selection).endsWith('\n')) {
    if (text && !text.endsWith('\n')) text += '\n';
  } else if (text.endsWith('\n')) text = text.slice(0, -1);
  return text.replace(/\n/g, eol);
}

export async function runInlineEdit(set: StoreSet, out: vscode.OutputChannel, target?: EditTarget): Promise<void> {
  // A question that is still open makes way for the new one; an edit that Claude works on does not.
  while (current && closeAskBox()) await current;
  if (current) {
    void vscode.window.showInformationMessage(BUSY);
    return;
  }
  current = guarded(set, out, target).finally(() => (current = undefined));
  await current;
}

async function guarded(set: StoreSet, out: vscode.OutputChannel, target?: EditTarget): Promise<void> {
  try {
    await edit(set, out, target);
  } catch (e) {
    out.appendLine(`edit: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
    void vscode.window.showErrorMessage(e instanceof ReviewLockedError ? MSG_LOCKED : `Claude Review: ${message(e)}`);
  } finally {
    cancelCurrent = undefined;
  }
}

// No message is awaited here: a toast's promise only settles when the user dismisses it.
async function edit(set: StoreSet, out: vscode.OutputChannel, target?: EditTarget): Promise<void> {
  const refuse = (text: string): void => {
    out.appendLine(`edit: ${text}`);
    void vscode.window.showWarningMessage(text);
  };

  const active = vscode.window.activeTextEditor;
  const uri = target?.uri ?? active?.document.uri;
  let range: vscode.Range | undefined = target?.range ?? active?.selection;
  if (!uri || !range) return refuse('Open a file and select the code to change.');
  const folder = uri.scheme === 'file' ? vscode.workspace.getWorkspaceFolder(uri) : undefined;
  const relPath = folder && toRelPath(folder.uri.fsPath, uri.fsPath);
  const storeNow = (): ReviewStore | undefined => (folder ? set.storeFor(folder) : undefined);
  if (!folder || !relPath || !storeNow()) return refuse('Claude can only edit files of an open folder.');
  if (await goesThroughLink(folder.uri.fsPath, relPath)) return refuse('Claude does not edit files behind a symbolic link.');

  const doc = await vscode.workspace.openTextDocument(uri);
  range = doc.validateRange(range);
  if (range.isEmpty) range = doc.lineAt(range.start.line).range;
  const lines = range.end.line - range.start.line + (range.end.character === 0 && range.end.line > range.start.line ? 0 : 1);
  if (lines > MAX_LINES || doc.getText(range).length > MAX_CHARS) {
    return refuse('The selection is too long. Select at most 400 lines or 40,000 characters.');
  }

  await storeNow()!.refresh();
  if (storeNow()!.running) return refuse(MSG_LOCKED);

  const startVersion = doc.version;
  // Everything up to the end of the selection: a save that changes it moves or changes the selected code.
  const upToEnd = new vscode.Range(new vscode.Position(0, 0), range.end);
  const prefix = doc.getText(upToEnd);
  const instruction = (target?.instruction ?? (await ask(uri, range)))?.trim();
  if (!instruction) return;
  const storageDir = storageDirFor(folder.uri.fsPath, process.env);
  // Claude can have started while the question was open.
  if ((await readState(storageDir)).running) return refuse(MSG_LOCKED);
  if (doc.isClosed || doc.version !== startVersion) return refuse('The file changed in the meantime. Select the code again.');

  if (doc.isDirty && !(await doc.save())) return refuse('The file could not be saved. Save it, then try again.');
  if (!doc.validateRange(range).isEqual(range) || doc.getText(upToEnd) !== prefix) {
    return refuse('Saving the file changed the code (for example format on save). Select it again.');
  }
  const version = doc.version;
  const bytes = await readDisk(uri.fsPath);
  if (bytes === undefined || !showsFile(bytes, doc.getText())) {
    return refuse('The editor does not show what the file holds. Save or reopen the file, then try again.');
  }
  const turn = (await readState(storageDir)).turnStartedAt;

  const selection = doc.getText(range);
  const lastLine = Math.min(doc.lineCount - 1, range.end.line + CONTEXT_LINES);
  const request: InlineEditRequest = {
    relPath,
    languageId: doc.languageId,
    instruction,
    before: lf(doc.getText(new vscode.Range(Math.max(0, range.start.line - CONTEXT_LINES), 0, range.start.line, range.start.character))).slice(-CONTEXT_CHARS),
    selection: lf(selection),
    after: lf(doc.getText(new vscode.Range(range.end, doc.lineAt(lastLine).range.end))).slice(0, CONTEXT_CHARS),
  };

  const cfg = vscode.workspace.getConfiguration('claudeReview.inlineEdit');
  const wanted = cfg.get<string>('model', 'sonnet');
  const model = ['haiku', 'sonnet', 'opus'].includes(wanted) ? wanted : 'sonnet';
  if (model !== wanted) out.appendLine(`edit: unknown model "${wanted}"; using sonnet.`);
  // An empty folder outside every workspace: project hooks and CLAUDE.md never load.
  const cwd = path.join(storageRoot(), 'inline-edit');
  await fsp.mkdir(cwd, { recursive: true });

  const abort = new AbortController();
  const cancel = (): void => abort.abort();
  cancelCurrent = cancel;
  const result = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'Claude is editing…', cancellable: true },
    (_progress, token) => {
      token.onCancellationRequested(cancel);
      return editor(request, { model, cwd, signal: abort.signal });
    },
  );
  cancelCurrent = undefined;
  if (abort.signal.aborted) {
    out.appendLine('edit: cancelled.');
    return;
  }
  if ('error' in result) {
    out.appendLine(`edit: ${result.error}`);
    void vscode.window.showErrorMessage(result.error);
    return;
  }
  const text = fitted(result.replacement, selection, doc.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n');
  if (text === selection) {
    void vscode.window.showInformationMessage(`Claude changed nothing. ${result.explanation}`.trim());
    return;
  }

  const notApplied = (why: string): void => {
    out.appendLine(`edit: ${why}`);
    void vscode.window.showWarningMessage(why, COPY).then((picked) => {
      if (picked === COPY) return vscode.env.clipboard.writeText(result.replacement);
    });
  };
  /** Why the answer no longer fits; undefined when the file and the folder are as they were when the code was sent. */
  const obstacle = async (): Promise<string | undefined> => {
    const state = await readState(storageDir);
    if (state.running || state.turnStartedAt !== turn) return `${MSG_LOCKED} Nothing was applied.`;
    const disk = await readDisk(uri.fsPath);
    // The document last: nothing is awaited between this check and the edit.
    return !storeNow() || !disk?.equals(bytes) || doc.isClosed || doc.version !== version ? CHANGED : undefined;
  };

  let why = mayLoseCharacters(bytes, doc.getText(), text) ? ENCODING : await obstacle();
  if (why) return notApplied(why);
  let created = false;
  const drop = async (): Promise<void> => {
    if (!created) return; // an older copy stays: it holds changes that are still to be reviewed
    try {
      await storeNow()?.dropBaseline(relPath, INLINE_EDIT_SESSION);
    } catch (e) {
      out.appendLine(`edit: the unused copy of ${relPath} was not removed: ${message(e)}`);
    }
  };
  try {
    created = (await storeNow()!.recordBaseline(relPath, bytes, INLINE_EDIT_SESSION)) === 'created';
  } catch (e) {
    return notApplied(e instanceof ReviewLockedError ? `${MSG_LOCKED} Nothing was applied.` : `No copy for Undo could be saved, so nothing was applied: ${message(e)}`);
  }

  why = await obstacle();
  if (!why) {
    const change = new vscode.WorkspaceEdit();
    change.replace(uri, range, text);
    if (!(await vscode.workspace.applyEdit(change))) why = CHANGED;
  }
  if (why) {
    await drop();
    return notApplied(why);
  }

  const applied = doc.version;
  let saved = false;
  try {
    saved = !doc.isDirty || (await doc.save());
  } catch (e) {
    out.appendLine(`edit: save failed: ${message(e)}`);
  }
  if (!saved) {
    // Take the change back, unless more was typed on top of it.
    if (doc.version === applied) {
      const back = new vscode.WorkspaceEdit();
      back.replace(uri, new vscode.Range(range.start, doc.positionAt(doc.offsetAt(range.start) + text.length)), selection);
      if (await vscode.workspace.applyEdit(back)) {
        await drop();
        return notApplied('The file could not be saved, so the change was taken back.');
      }
    }
    refuse('The file could not be saved. The change is in the editor but not saved.');
    return;
  }

  // Again, in case the copy went away while the file was being saved (storage cleaned up, another window).
  try {
    await storeNow()?.recordBaseline(relPath, bytes, INLINE_EDIT_SESSION);
  } catch (e) {
    out.appendLine(`edit: could not check the copy of ${relPath}: ${message(e)}`);
    if (!(e instanceof ReviewLockedError)) void vscode.window.showWarningMessage(`The change is saved, but Undo may not work for it: ${message(e)}`);
  }
  out.appendLine(`edit: ${relPath} (model ${model}): ${result.explanation}`);
}

export function registerInlineEdit(ctx: vscode.ExtensionContext, set: StoreSet, out: vscode.OutputChannel): void {
  registerAskBox(ctx);
  ctx.subscriptions.push(vscode.commands.registerCommand('claudeReview.inlineEdit', () => runInlineEdit(set, out)));
}
