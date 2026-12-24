// The question box of "Edit with Claude", in the code next to the selection. VS Code has no input box for that, so this is
// a comment thread without comments: it opens with the cursor in its text field, and it closes when the user answers.
import * as vscode from 'vscode';
import { chooseEditModel, editModelLabel } from './model';

const OPEN_KEY = 'claudeReview.editBoxOpen';
/** How long the box may take to come up. */
const FOCUS_MS = 3000;
const QUESTION = 'What should Claude change? (Enter to send, Esc to close)';

let controller: vscode.CommentController | undefined;
let finish: ((instruction: string | undefined) => void) | undefined;
/** Puts the cursor back in the open box. */
let refocus: (() => Promise<unknown>) | undefined;

/** The line that the box opens under: the one above the selection, so that the selected code stays in view below it. */
function anchor(range: vscode.Range): vscode.Range {
  if (range.start.line > 0) return new vscode.Range(range.start.line - 1, 0, range.start.line - 1, 0);
  const last = range.end.character === 0 && range.end.line > 0 ? range.end.line - 1 : range.end.line;
  return new vscode.Range(last, 0, last, 0);
}

const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Put the cursor in the box. VS Code opens a thread that an extension made without giving it the focus, and what the user
 * types would then replace the selected code. Its "previous comment" command does focus a thread, and says that it found
 * ours by selecting `place`. False: the box did not come up.
 */
async function focusBox(editor: vscode.TextEditor, place: vscode.Range): Promise<boolean> {
  const selected = editor.selection;
  const until = Date.now() + FOCUS_MS;
  try {
    while (Date.now() < until && finish) {
      const after = new vscode.Position(place.start.line, 1);
      const cursor = editor.document.validatePosition(after).character > 0 ? after : new vscode.Position(place.start.line + 1, 0);
      editor.selection = new vscode.Selection(cursor, cursor);
      await vscode.commands.executeCommand('editor.action.previousCommentThreadAction');
      for (let i = 0; i < 5 && !editor.selection.isEqual(place); i++) await pause(10);
      if (editor.selection.isEqual(place)) {
        await vscode.commands.executeCommand('widgetNavigation.focusNext');
        return true;
      }
    }
    return !finish; // closed meanwhile
  } finally {
    editor.selection = selected;
  }
}

/** End the question. False when none is open. */
function end(instruction: string | undefined): boolean {
  const resolve = finish;
  finish = undefined; // at once: focusBox stops when it sees this
  resolve?.(instruction);
  return resolve !== undefined;
}

/** Close the box without an answer. False when it is not open. */
export const closeAskBox = (): boolean => end(undefined);

/**
 * Give the focus back to the code. While the box has it, VS Code reports the text field of the box as the active editor:
 * the next edit would take that for the file to change.
 */
async function focusCode(): Promise<void> {
  await vscode.commands.executeCommand('workbench.action.focusActiveEditorGroup');
  for (let i = 0; i < 50 && vscode.window.activeTextEditor?.document.uri.scheme === 'comment'; i++) await pause(10);
}

const askAtTop = (): Thenable<string | undefined> =>
  vscode.window.showInputBox({ prompt: 'What should Claude change?', ignoreFocusOut: true });

/** Ask what to change, next to `range`. Undefined: closed without an answer. */
export async function askInEditor(uri: vscode.Uri, range: vscode.Range): Promise<string | undefined> {
  const editor = vscode.window.activeTextEditor;
  // Comments switched off in VS Code: the box would never show.
  const shown = vscode.workspace.getConfiguration('comments').get<boolean>('visible') !== false;
  if (!controller || !shown || editor?.document.uri.toString() !== uri.toString()) return askAtTop();
  closeAskBox();
  const place = anchor(range);
  editor.revealRange(new vscode.Range(place.start, range.start), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
  const thread = controller.createCommentThread(uri, place, []);
  const showModel = (): void => void (thread.label = `Edit with Claude (model: ${editModelLabel()})`);
  showModel();
  thread.canReply = true;
  thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
  const closed = vscode.workspace.onDidCloseTextDocument((d) => {
    if (d.uri.toString() === uri.toString()) closeAskBox();
  });
  const modelChanged = vscode.workspace.onDidChangeConfiguration((e) => {
    if (e.affectsConfiguration('claudeReview.inlineEdit.model')) showModel();
  });
  void vscode.commands.executeCommand('setContext', OPEN_KEY, true);
  try {
    const answer = new Promise<string | undefined>((resolve) => (finish = resolve));
    refocus = () => focusBox(editor, place);
    if (await refocus()) return await answer;
  } finally {
    finish = undefined;
    refocus = undefined;
    closed.dispose();
    modelChanged.dispose();
    thread.dispose();
    void vscode.commands.executeCommand('setContext', OPEN_KEY, false);
    await focusCode();
  }
  return askAtTop();
}

export function registerAskBox(ctx: vscode.ExtensionContext): void {
  controller = vscode.comments.createCommentController('claudeReview.edit', 'Edit with Claude');
  controller.options = { prompt: QUESTION, placeHolder: QUESTION };
  ctx.subscriptions.push(
    controller,
    { dispose: () => void closeAskBox() },
    vscode.commands.registerCommand('claudeReview.inlineEditSend', (reply?: { text?: string }) => {
      if (reply?.text?.trim()) end(reply.text);
    }),
    vscode.commands.registerCommand('claudeReview.inlineEditClose', () => void closeAskBox()),
    // In the title of the box, not next to Send: VS Code empties and folds the box after every button there.
    vscode.commands.registerCommand('claudeReview.inlineEditModel', async () => {
      await chooseEditModel();
      await refocus?.(); // the list took the focus from the box
    }),
  );
}
