import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { captureBaseline } from '../../src/hook/capture';
import { runHook } from '../../src/hook/hook';
import { writeState } from '../../src/hook/state';
import { baselinePath, storageDirFor } from '../../src/shared/paths';
import { retryTransient } from '../../src/shared/retry';

async function testApi(): Promise<any> {
  const ext = vscode.extensions.getExtension('JEANSZJEANSZ.claude-reviewer')!;
  return (await ext.activate())._test;
}

const wsDir = () => vscode.workspace.workspaceFolders![0].uri.fsPath;
const storage = () => storageDirFor(wsDir(), process.env);

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 8000): Promise<void> {
  const end = Date.now() + timeoutMs * (process.env.CI ? 3 : 1);
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > end) throw new Error('waitFor: timed out');
    await new Promise((r) => setTimeout(r, 50));
  }
}

const allRunning = async (want: boolean) => {
  const api = await testApi();
  await waitFor(() => [...api.stores.values()].every((s: any) => s.running === want));
};

const diffTabs = () =>
  vscode.window.tabGroups.all
    .flatMap((g) => g.tabs)
    .filter((t) => t.input instanceof vscode.TabInputTextDiff && (t.input as vscode.TabInputTextDiff).original.scheme === 'claude-review');

suite('turn lifecycle', () => {
  const w = vscode.window as any;
  const realWarn = w.showWarningMessage;
  const realInfo = w.showInformationMessage;

  setup(async () => {
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    const baselines = path.join(storage(), 'baselines');
    for (const name of fs.existsSync(baselines) ? fs.readdirSync(baselines) : []) {
      await retryTransient(async () => fs.rmSync(path.join(baselines, name), { force: true }));
    }
    await writeState(storage(), false);
    fs.writeFileSync(path.join(wsDir(), 'a.txt'), 'original\n');
    const api = await testApi();
    api.lifecycle.setNow(Date.now);
    for (const s of api.stores.values()) await s.refresh();
    await allRunning(false);
  });

  teardown(async () => {
    w.showWarningMessage = realWarn;
    w.showInformationMessage = realInfo;
    (await testApi()).lifecycle.setNow(Date.now);
    await writeState(storage(), false);
    // Other tests expect a folder without history: Disable asks about it.
    await retryTransient(async () => fs.rmSync(path.join(storage(), 'history'), { recursive: true, force: true }));
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  test('actions disabled while running', async () => {
    await captureBaseline(wsDir(), 'a.txt', process.env);
    fs.writeFileSync(path.join(wsDir(), 'a.txt'), 'changed by claude\n');
    await writeState(storage(), true);
    await allRunning(true);
    const probe = (await testApi()).lifecycle.contextValues();
    assert.strictEqual(probe.running, true);
    assert.strictEqual(probe.hasPending, true);
    const origErr = w.showErrorMessage;
    const errors: string[] = [];
    w.showErrorMessage = async (m: string) => {
      errors.push(m);
      return undefined;
    };
    try {
      await vscode.commands.executeCommand('claudeReview.acceptAll');
    } finally {
      w.showErrorMessage = origErr;
    }
    assert.strictEqual(errors.length, 1);
    assert.ok(errors[0].includes('Claude is still working'), errors[0]);
    assert.strictEqual(fs.readFileSync(path.join(wsDir(), 'a.txt'), 'utf8'), 'changed by claude\n');
  });

  test('after an interrupted turn the actions work at once', async () => {
    const api = await testApi();
    const file = path.join(wsDir(), 'a.txt');
    const env = { ...process.env, CLAUDE_PROJECT_DIR: wsDir() };
    const run = (event: string, extra: object = {}) => runHook(['--claude-review', event], JSON.stringify({ session_id: 'esc', ...extra }), env);
    await run('UserPromptSubmit');
    await run('PreToolUse', { tool_name: 'Edit', tool_input: { file_path: file } });
    fs.writeFileSync(file, 'changed by claude\n');
    await allRunning(true);
    await run('Interrupt'); // Esc
    await allRunning(false);
    await waitFor(() => [...api.stores.values()].some((s: any) => s.files.length === 1));
    w.showWarningMessage = async () => 'Reject All';
    await vscode.commands.executeCommand('claudeReview.rejectAll');
    await waitFor(() => fs.readFileSync(file, 'utf8') === 'original\n');
    await waitFor(() => !fs.existsSync(baselinePath(storage(), 'a.txt')));
  });

  test("Unlock leaves a crashed turn's changes pending at the next prompt", async () => {
    const api = await testApi();
    const file = path.join(wsDir(), 'a.txt');
    const env = { ...process.env, CLAUDE_PROJECT_DIR: wsDir() };
    const run = (event: string, extra: object = {}) => runHook(['--claude-review', event], JSON.stringify({ session_id: 'crash', ...extra }), env);
    let clock = Date.now();
    api.lifecycle.setNow(() => clock);
    await run('UserPromptSubmit');
    await run('PreToolUse', { tool_name: 'Edit', tool_input: { file_path: file } });
    fs.writeFileSync(file, 'changed by claude\n');
    await allRunning(true);
    await waitFor(() => [...api.stores.values()].some((s: any) => s.files.length === 1));
    clock = Date.now() + 31 * 60_000;
    w.showWarningMessage = async () => 'Unlock';
    await vscode.commands.executeCommand('claudeReview.unlock');
    await allRunning(false);
    await run('UserPromptSubmit');
    assert.ok(fs.existsSync(baselinePath(storage(), 'a.txt')), 'the crashed turn is not auto-kept');
  });

  test('stale running offers unlock', async () => {
    const api = await testApi();
    let clock = Date.now();
    api.lifecycle.setNow(() => clock);
    await writeState(storage(), true);
    await allRunning(true);
    api.lifecycle.check();
    assert.ok(api.statusBar.text.includes('editing'), api.statusBar.text);
    clock += 29 * 60_000;
    api.lifecycle.check();
    assert.ok(api.statusBar.text.includes('editing'), api.statusBar.text);
    clock += 2 * 60_000;
    api.lifecycle.check();
    assert.strictEqual(api.statusBar.text, 'Claude Reviewer: locked (stale)');
    assert.strictEqual(api.statusBar.command, 'claudeReview.unlock');

    const prompts: string[] = [];
    w.showWarningMessage = async (m: string, ...rest: unknown[]) => {
      prompts.push(m);
      return rest.find((r) => r === 'Unlock');
    };
    await vscode.commands.executeCommand('claudeReview.unlock');
    assert.strictEqual(prompts.length, 1);
    await allRunning(false);
    await waitFor(() => !api.statusBar.text.includes('stale'));
    assert.strictEqual(api.statusBar.command, 'claudeReview.openOverview');
    assert.strictEqual(api.lifecycle.contextValues().running, false);
  });

  test('Unlock works after the clock was set back', async () => {
    const api = await testApi();
    await writeState(storage(), true); // the last sign of life: two hours in the future from here on
    await allRunning(true);
    let clock = Date.now() - 2 * 3_600_000;
    api.lifecycle.now = () => clock; // not setNow: the window was open meanwhile, so its last activity is in the future too
    api.lifecycle.check();
    clock += 31 * 60_000;
    api.lifecycle.check();
    assert.strictEqual(api.statusBar.text, 'Claude Reviewer: locked (stale)');
    w.showWarningMessage = async () => 'Unlock';
    await vscode.commands.executeCommand('claudeReview.unlock');
    await allRunning(false);
  });

  test('declining unlock keeps the lock', async () => {
    const api = await testApi();
    let clock = Date.now();
    api.lifecycle.setNow(() => clock);
    await writeState(storage(), true);
    await allRunning(true);
    clock += 31 * 60_000;
    api.lifecycle.check();
    w.showWarningMessage = async () => undefined;
    await vscode.commands.executeCommand('claudeReview.unlock');
    assert.strictEqual(api.statusBar.text, 'Claude Reviewer: locked (stale)');
    assert.ok([...api.stores.values()].every((s: any) => s.running));
  });

  test('open review diff refreshes while running', async () => {
    await captureBaseline(wsDir(), 'a.txt', process.env);
    fs.writeFileSync(path.join(wsDir(), 'a.txt'), 'first edit\n');
    const api = await testApi();
    for (const s of api.stores.values()) await s.refresh();
    const ref = [...api.stores.values()][0].files[0];
    assert.ok(ref, 'pending file');
    await vscode.commands.executeCommand('claudeReview.openFile', 'a.txt');
    await waitFor(() => diffTabs().length === 1);
    await writeState(storage(), true);
    await allRunning(true);
    fs.writeFileSync(path.join(wsDir(), 'a.txt'), 'second edit while running\n');
    const modifiedText = () => {
      const input = diffTabs()[0].input as vscode.TabInputTextDiff;
      return vscode.workspace.textDocuments.find((d) => d.uri.toString() === input.modified.toString())?.getText();
    };
    await waitFor(() => modifiedText() === 'second edit while running\n', 1500);
  });

  test('unlock when not stale does nothing', async () => {
    const api = await testApi();
    await writeState(storage(), true);
    await allRunning(true);
    let prompts = 0;
    w.showWarningMessage = async () => {
      prompts++;
      return 'Unlock';
    };
    await vscode.commands.executeCommand('claudeReview.unlock');
    assert.strictEqual(prompts, 0);
    assert.ok([...api.stores.values()].every((s: any) => s.running));
  });

  test('activity while the unlock modal is open keeps the lock', async () => {
    const api = await testApi();
    let clock = Date.now();
    api.lifecycle.setNow(() => clock);
    await writeState(storage(), true);
    await allRunning(true);
    clock += 31 * 60_000;
    api.lifecycle.check();
    assert.strictEqual(api.statusBar.text, 'Claude Reviewer: locked (stale)');
    w.showWarningMessage = async () => {
      // Claude wakes up and records a new baseline while the modal is showing.
      await captureBaseline(wsDir(), 'a.txt', process.env);
      fs.writeFileSync(path.join(wsDir(), 'a.txt'), 'late edit\n');
      await waitFor(() => [...api.stores.values()].some((s: any) => s.files.length === 1));
      return 'Unlock';
    };
    const infos: string[] = [];
    w.showInformationMessage = async (m: string) => void infos.push(m);
    await vscode.commands.executeCommand('claudeReview.unlock');
    assert.deepStrictEqual(infos, ['Claude Reviewer: still locked, because Claude is active.']);
    assert.ok([...api.stores.values()].every((s: any) => s.running));
    assert.ok(api.statusBar.text.includes('editing'), api.statusBar.text);
  });

  const stateStamps = (api: any) => [...api.stores.values()].map((s: any) => s.stateUpdatedAt).join();

  test('a state.json rewrite without file changes resets the stale timer', async () => {
    const api = await testApi();
    let clock = Date.now();
    api.lifecycle.setNow(() => clock);
    await writeState(storage(), true);
    await allRunning(true);
    clock += 29 * 60_000;
    api.lifecycle.check();
    const before = stateStamps(api);
    await new Promise((r) => setTimeout(r, 5));
    await writeState(storage(), true);
    await waitFor(() => stateStamps(api) !== before);
    clock += 2 * 60_000;
    api.lifecycle.check();
    assert.ok(api.statusBar.text.includes('editing'), api.statusBar.text);
  });

  test('a new turn while the unlock modal is open keeps the lock', async () => {
    const api = await testApi();
    let clock = Date.now();
    api.lifecycle.setNow(() => clock);
    await writeState(storage(), true);
    await allRunning(true);
    clock += 31 * 60_000;
    api.lifecycle.check();
    assert.strictEqual(api.statusBar.text, 'Claude Reviewer: locked (stale)');
    w.showWarningMessage = async () => {
      const before = stateStamps(api);
      await new Promise((r) => setTimeout(r, 5));
      await writeState(storage(), true);
      await waitFor(() => stateStamps(api) !== before);
      return 'Unlock';
    };
    await vscode.commands.executeCommand('claudeReview.unlock');
    assert.ok([...api.stores.values()].every((s: any) => s.running));
    assert.ok(api.statusBar.text.includes('editing'), api.statusBar.text);
  });

  test('a new prompt auto-keeps pending changes: store, Review tab and status bar drop them', async () => {
    const api = await testApi();
    const file = path.join(wsDir(), 'a.txt');
    await captureBaseline(wsDir(), 'a.txt', process.env);
    fs.writeFileSync(file, 'changed by claude\n');
    for (const s of api.stores.values()) await s.refresh();
    await waitFor(() => api.statusBar.text.includes('1 file'));
    await vscode.commands.executeCommand('claudeReview.openOverview');
    await waitFor(() => (api.overview.html() ?? '').includes('changed by claude'));
    await runHook(['--claude-review', 'UserPromptSubmit'], '{}', { ...process.env, CLAUDE_PROJECT_DIR: wsDir() });
    assert.ok(!fs.existsSync(baselinePath(storage(), 'a.txt')));
    assert.strictEqual(fs.readFileSync(file, 'utf8'), 'changed by claude\n');
    // No manual refresh: the storage-dir watcher picks up the vanished baseline and the new turn.
    await waitFor(() => [...api.stores.values()].every((s: any) => s.running && s.files.length === 0));
    assert.ok(api.statusBar.text.includes('editing'), api.statusBar.text);
    await writeState(storage(), false); // the turn ends with no new changes
    await allRunning(false);
    await waitFor(() => api.statusBar.text === '');
    await waitFor(() => !api.overview.panel.isOpen || !(api.overview.html() ?? '').includes('changed by claude'));
  });
});
