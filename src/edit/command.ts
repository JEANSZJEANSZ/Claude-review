import * as vscode from 'vscode';
import type { StoreSet } from '../ui/stores';
import type { InlineEditRequest, InlineEditResult } from './inlineEdit';

/** `sessionId` of the copies made for these edits: the next prompt does not keep them, like the changes of another chat. */
export const INLINE_EDIT_SESSION = 'inline-edit';

export interface EditTarget {
  uri: vscode.Uri;
  range: vscode.Range;
  /** Given: no input box. */
  instruction?: string;
}

/** Asks Claude; replaced in tests. */
export type Editor = (req: InlineEditRequest, opts: { model: string; cwd: string; signal: AbortSignal }) => Promise<InlineEditResult>;

/** Test hook: replace the call to Claude and the answer of the input box. No arguments: the real ones again. */
export function __setEditorForTests(_editor?: Editor, _instruction?: string): void {}

/** Test hook: press Cancel on the running notification. False when nothing is running. */
export function __cancelEditForTests(): boolean {
  return false;
}

export async function runInlineEdit(_set: StoreSet, _out: vscode.OutputChannel, _target?: EditTarget): Promise<void> {
  void vscode.window.showInformationMessage('Not available yet.');
}

export function registerInlineEdit(ctx: vscode.ExtensionContext, set: StoreSet, out: vscode.OutputChannel): void {
  ctx.subscriptions.push(vscode.commands.registerCommand('claudeReview.inlineEdit', () => runInlineEdit(set, out)));
}
