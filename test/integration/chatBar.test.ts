import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { captureBaseline } from '../../src/hook/capture';
import { writeState } from '../../src/hook/state';
import { storageDirFor } from '../../src/shared/paths';
import { retryTransient } from '../../src/shared/retry';

const wsDir = () => vscode.workspace.workspaceFolders![0].uri.fsPath;
const storage = () => storageDirFor(wsDir(), process.env);
const testApi = async (): Promise<any> => (await vscode.extensions.getExtension('local.claude-review')!.activate())._test;
const folderKey = () => vscode.workspace.workspaceFolders![0].uri.toString();

async function waitFor(p: () => boolean | Promise<boolean>, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await p())) {
    if (Date.now() > end) throw new Error('waitFor: timed out');
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function simulateClaude(rel: string, from: string, to: string): Promise<void> {
  const abs = path.join(wsDir(), rel);
  fs.writeFileSync(abs, from);
  await writeState(storage(), true);
  try {
    await captureBaseline(wsDir(), rel, process.env);
    fs.writeFileSync(abs, to);
  } finally {
    await writeState(storage(), false);
  }
  const api = await testApi();
  await waitFor(async () => {
    for (const s of api.stores.values()) await s.refresh();
    return [...api.stores.values()].some((s: any) => !s.running && s.files.some((f: any) => f.relPath === rel));
  });
}

suite('chat bar (Claude sidebar view)', () => {
  setup(async () => {
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    const baselines = path.join(storage(), 'baselines');
    for (const name of fs.existsSync(baselines) ? fs.readdirSync(baselines) : []) {
      await retryTransient(async () => fs.rmSync(path.join(baselines, name), { force: true }));
    }
    await writeState(storage(), false);
    const api = await testApi();
    for (const s of api.stores.values()) await s.refresh();
  });

  test('is contributed into both Claude Code sidebar containers, shown only with pending changes', () => {
    const views = vscode.extensions.getExtension('local.claude-review')!.packageJSON.contributes.views;
    assert.deepStrictEqual(
      [views['claude-sidebar-secondary'][0].id, views['claude-sidebar'][0].id],
      ['claudeReview.chatBar', 'claudeReview.chatBarPrimary'],
    );
    for (const c of ['claude-sidebar-secondary', 'claude-sidebar']) {
      assert.strictEqual(views[c][0].type, 'webview');
      assert.strictEqual(views[c][0].when, 'claudeReview.hasPending');
    }
  });

  test('lists pending files with counts; Keep File and Undo All run the real commands', async () => {
    const api = await testApi();
    await simulateClaude('a.txt', '1\n2\n', 'X\n2\nY\n');
    await simulateClaude('b.txt', 'b\n', 'B\n');
    await waitFor(() => api.chatBar.body().includes('2 Files'));
    const body = api.chatBar.body();
    assert.match(body, /<span class="name">a\.txt<\/span>.*<span class="plus">\+2<\/span><span class="minus">−1<\/span>/);
    api.chatBar.handle({ type: 'accept', folderKey: folderKey(), relPath: 'a.txt' });
    await waitFor(() => api.chatBar.body().includes('1 File<'));
    assert.strictEqual(fs.readFileSync(path.join(wsDir(), 'a.txt'), 'utf8'), 'X\n2\nY\n');
    const w = vscode.window as any;
    const orig = w.showWarningMessage;
    w.showWarningMessage = async (_m: string, _o: unknown, ...items: string[]) => items[0];
    try {
      api.chatBar.handle({ type: 'rejectAll' });
      await waitFor(() => api.chatBar.body().includes('No pending Claude changes.'));
    } finally {
      w.showWarningMessage = orig;
    }
    assert.strictEqual(fs.readFileSync(path.join(wsDir(), 'b.txt'), 'utf8'), 'b\n');
  });

  test('messages with missing fields are ignored', async () => {
    const api = await testApi();
    await simulateClaude('a.txt', '1\n', 'X\n');
    api.chatBar.handle({ type: 'accept', folderKey: folderKey() });
    api.chatBar.handle({ type: 'nope' });
    api.chatBar.handle(undefined);
    await new Promise((r) => setTimeout(r, 300));
    assert.match(api.chatBar.body(), /1 File</);
    api.chatBar.handle({ type: 'reject', folderKey: folderKey(), relPath: 'a.txt' });
    await waitFor(() => api.chatBar.body().includes('No pending Claude changes.'));
  });
});
