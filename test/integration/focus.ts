import * as vscode from 'vscode';

const FOCUS_WAIT_MS = 3000;

/**
 * For a test that needs the keyboard focus (VS Code sends Undo to the focused element): bring the test window to the
 * front and wait for it. Without focus the test is skipped, with the reason printed: that is not a product bug.
 */
export async function requireFocus(ctx: Mocha.Context): Promise<void> {
  if (!vscode.window.state.focused) {
    // Not awaited, so the wait below is the only limit. An older VS Code without this command only waits.
    vscode.commands.executeCommand('workbench.action.focusWindow').then(undefined, () => undefined);
    const end = Date.now() + FOCUS_WAIT_MS;
    while (!vscode.window.state.focused && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
  }
  if (vscode.window.state.focused) return;
  console.log('skipped: the test window has no focus');
  ctx.skip();
}
