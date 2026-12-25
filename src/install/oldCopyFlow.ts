import * as path from 'node:path';
import * as vscode from 'vscode';
import { OLD_COPY_KEY, OLD_ID, oldCopyOnDisk, projectsToRemember, putHooksBack } from './oldCopy';

const REMOVE = 'Remove Old Copy';
const POLL_MS = 2000;
const POLL_FOR_MS = 3 * 60_000;

const remembered = (ctx: vscode.ExtensionContext): string[] => ctx.globalState.get<string[]>(OLD_COPY_KEY, []);

/** True when the copy with the old ID is installed: the caller must not register anything, the old copy still works. */
export function waitForOldCopy(ctx: vscode.ExtensionContext, out: vscode.OutputChannel): boolean {
  const old = vscode.extensions.getExtension(OLD_ID);
  if (!old || old.id.toLowerCase() === ctx.extension.id.toLowerCase()) return false;
  out.appendLine(`${OLD_ID} ${old.packageJSON?.version ?? ''} is still installed: this copy waits until it is removed.`);
  void (async () => {
    try {
      // Before the question: the old copy can also be removed in the Extensions view.
      await ctx.globalState.update(OLD_COPY_KEY, projectsToRemember(remembered(ctx)));
      const choice = await vscode.window.showWarningMessage(
        'Claude Review has a new publisher, and the old copy is still installed. Remove the old copy to use this one. Your changes in review, History and settings stay. The window reloads.',
        REMOVE,
      );
      if (choice !== REMOVE) return;
      await ctx.globalState.update(OLD_COPY_KEY, projectsToRemember(remembered(ctx)));
      await vscode.commands.executeCommand('workbench.extensions.uninstallExtension', OLD_ID);
      await vscode.commands.executeCommand('workbench.action.reloadWindow');
    } catch (e) {
      out.appendLine(`removing the old copy failed: ${e instanceof Error ? e.message : String(e)}`);
      void vscode.window.showErrorMessage('Claude Review: the old copy could not be removed. Uninstall Claude Review by MarqoChocolate in the Extensions view, then reload the window.');
    }
  })();
  return true;
}

/**
 * The uninstall script of the old copy runs at the next start of the editor, at about the same time as this. Once its
 * folder is gone the script is done, and the hooks it removed are written again. If that takes longer, the next window does it.
 */
export function restoreAfterOldCopy(ctx: vscode.ExtensionContext, out: vscode.OutputChannel, turnEnd: () => Promise<boolean>, written: () => void): void {
  if (remembered(ctx).length === 0) return;
  const until = Date.now() + POLL_FOR_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  const look = async (): Promise<void> => {
    try {
      if (disposed) return;
      if (oldCopyOnDisk(ctx.extensionPath)) {
        if (Date.now() < until) timer = setTimeout(() => void look(), POLL_MS);
        return;
      }
      const failed = await putHooksBack(remembered(ctx), path.join(ctx.extensionPath, 'dist', 'hook.js'), await turnEnd(), (m) => out.appendLine(m));
      await ctx.globalState.update(OLD_COPY_KEY, failed.length > 0 ? failed : undefined);
      written();
    } catch (e) {
      out.appendLine(`putting hooks back failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };
  void look();
  ctx.subscriptions.push({
    dispose: () => {
      disposed = true;
      if (timer) clearTimeout(timer);
    },
  });
}
