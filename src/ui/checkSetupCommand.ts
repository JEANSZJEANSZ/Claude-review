import * as path from 'node:path';
import * as vscode from 'vscode';
import { type Check, checkFolder, checkPrograms, checkStorage, countProblems, formatReport, NEVER_USED, runProgram, type Section, trialRun } from '../install/checkSetup';

const SYSTEMS: Partial<Record<NodeJS.Platform, string>> = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' };

async function check(ctx: vscode.ExtensionContext): Promise<Section[]> {
  const system = SYSTEMS[process.platform] ?? process.platform;
  const { node, git } = await checkPrograms(runProgram, !!vscode.env.remoteName);
  const trial = node.status === 'ok' ? await trialRun(path.join(ctx.extensionPath, 'dist', 'hook.js'), runProgram, git.status === 'ok') : [];
  const shellOff: Check[] = vscode.workspace.getConfiguration('claudeReview').get<boolean>('trackBash', true)
    ? []
    : [{ status: 'info', text: 'Changes by shell commands are not shown, because the setting claudeReview.trackBash is off.' }];
  const machine: Section = {
    title: `This machine (${system}${vscode.env.remoteName ? `, remote: ${vscode.env.remoteName}` : ''}), Claude Reviewer ${ctx.extension.packageJSON?.version ?? ''}`,
    checks: [node, git, checkStorage(), ...trial, ...shellOff],
  };
  const folders = (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === 'file');
  if (folders.length === 0) {
    return [machine, { title: 'Folder', checks: [{ status: 'info', text: 'No folder is open.', fix: 'Open your project folder, then check again.' }] }];
  }
  return [machine, ...folders.map((f) => ({ title: `Folder ${f.name}`, checks: checkFolder(f.uri.fsPath, ctx.extensionPath) }))];
}

/** "Claude Reviewer: Check Setup". Returns the report, for tests. */
export function registerCheckSetup(ctx: vscode.ExtensionContext, out: vscode.OutputChannel): void {
  ctx.subscriptions.push(
    vscode.commands.registerCommand('claudeReview.checkSetup', async (): Promise<Section[]> => {
      const sections = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Claude Reviewer: checking the setup...' }, () => check(ctx));
      out.appendLine('');
      out.appendLine('--- Check Setup ---');
      for (const line of formatReport(sections)) out.appendLine(line);
      out.show(true);
      const n = countProblems(sections);
      const unused = sections.some((s) => s.checks.some((c) => c.text === NEVER_USED));
      if (n === 0 && unused) void vscode.window.showInformationMessage('Claude Reviewer: this machine is ready, but Claude has not used the hooks here yet. The Output panel says what to do.');
      else if (n === 0) void vscode.window.showInformationMessage('Claude Reviewer: no setup problems found. The details are in the Output panel.');
      else void vscode.window.showWarningMessage(`Claude Reviewer: ${n} setup problem${n === 1 ? '' : 's'} found. The Output panel says what to do.`);
      return sections;
    }),
  );
}
