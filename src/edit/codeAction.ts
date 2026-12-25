import * as vscode from 'vscode';
import { noLinks } from '../ui/noLinks';
import type { StoreSet } from '../ui/stores';
import { runInlineEdit } from './command';
import { fixInstruction, pickProblems, type Problem } from './fixPrompt';

/** Lines around the problem that are part of the selection, so that the fix has room. */
const AROUND = 10;
/** Lines from the first problem on that one edit covers: with the lines around them below the limit of an edit. */
const MAX_SPAN = 370;

const usable = (d: vscode.Diagnostic): boolean => d.severity <= vscode.DiagnosticSeverity.Warning;

function toProblem(d: vscode.Diagnostic): Problem {
  const code = typeof d.code === 'object' ? d.code.value : d.code;
  return {
    message: d.message,
    source: d.source,
    code: code === undefined ? undefined : String(code),
    startLine: d.range.start.line + 1,
    endLine: d.range.end.line + 1,
  };
}

/** The errors and warnings at the cursor, for a command that was started without the light bulb. */
function atCursor(): [vscode.Uri, Problem[]] | undefined {
  const editor = vscode.window.activeTextEditor;
  if (!editor) return undefined;
  const found = vscode.languages
    .getDiagnostics(editor.document.uri)
    .filter((d) => usable(d) && d.range.start.line <= editor.selection.end.line && d.range.end.line >= editor.selection.start.line);
  return found.length > 0 ? [editor.document.uri, pickProblems(found.map(toProblem))] : undefined;
}

async function fixInPlace(set: StoreSet, out: vscode.OutputChannel, uri: vscode.Uri, found: Problem[]): Promise<void> {
  const end = Math.min(...found.map((p) => p.startLine)) + MAX_SPAN - 1;
  const problems = found.filter((p) => p.startLine <= end).map((p) => ({ ...p, endLine: Math.min(p.endLine, end) }));
  const doc = await vscode.workspace.openTextDocument(uri);
  const last = doc.lineCount - 1;
  // The file can have become shorter since the light bulb was shown.
  const clamp = (line: number) => Math.min(last, Math.max(0, line));
  const from = clamp(Math.min(...problems.map((p) => p.startLine)) - 1 - AROUND);
  const to = clamp(Math.max(...problems.map((p) => p.endLine)) - 1 + AROUND);
  const inSelection = problems.map((p) => ({
    ...p,
    startLine: clamp(p.startLine - 1) - from + 1,
    endLine: clamp(p.endLine - 1) - from + 1,
  }));
  const range = new vscode.Range(from, 0, to, doc.lineAt(to).range.end.character);
  await runInlineEdit(set, out, { uri, range, instruction: fixInstruction(inSelection) });
}

/**
 * The light-bulb entry on errors and warnings, and its command `fixWithClaude`. Claude Code has its own entry that
 * opens a chat ("Fix with Claude Code"), so there is none here.
 */
export function registerFixWithClaude(ctx: vscode.ExtensionContext, set: StoreSet, out: vscode.OutputChannel): void {
  const command = 'claudeReview.fixWithClaude';
  const title = 'Fix with Claude';

  const provider: vscode.CodeActionProvider = {
    provideCodeActions(doc, _range, context) {
      if (doc.uri.scheme !== 'file' || !vscode.workspace.getWorkspaceFolder(doc.uri)) return [];
      const found = context.diagnostics.filter(usable);
      if (found.length === 0) return [];
      const action = new vscode.CodeAction(title, vscode.CodeActionKind.QuickFix);
      action.command = { command, title, arguments: [doc.uri, pickProblems(found.map(toProblem))] };
      action.diagnostics = found;
      return [action];
    },
  };

  ctx.subscriptions.push(
    vscode.commands.registerCommand(command, async (uri?: vscode.Uri, problems?: Problem[]) => {
      try {
        const target: [vscode.Uri, Problem[]] | undefined = uri && problems?.length ? [uri, problems] : atCursor();
        if (!target) {
          void vscode.window.showInformationMessage('Put the cursor on an error or warning first.');
          return;
        }
        await fixInPlace(set, out, ...target);
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        out.appendLine(`${command} failed: ${message}`);
        void vscode.window.showErrorMessage(noLinks(`Claude Reviewer: ${message}`));
      }
    }),
    vscode.languages.registerCodeActionsProvider({ scheme: 'file' }, provider, {
      providedCodeActionKinds: [vscode.CodeActionKind.QuickFix],
    }),
  );
}
