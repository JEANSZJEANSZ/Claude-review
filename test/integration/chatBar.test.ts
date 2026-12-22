import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { captureBaseline } from '../../src/hook/capture';
import { writeState } from '../../src/hook/state';
import { storageDirFor } from '../../src/shared/paths';
import { retryTransient } from '../../src/shared/retry';
import { CLAUDE_CODE_EXTENSION, claudeCodeInstalled } from '../../src/ui/chatBar';

const wsDir = () => vscode.workspace.workspaceFolders![0].uri.fsPath;
const storage = () => storageDirFor(wsDir(), process.env);
const testApi = async (): Promise<any> => (await vscode.extensions.getExtension('MarqoChocolate.claude-review')!.activate())._test;
const folderKey = () => vscode.workspace.workspaceFolders![0].uri.toString();

async function waitFor(p: () => boolean | Promise<boolean>, ms = 8000): Promise<void> {
  const end = Date.now() + ms * (process.env.CI ? 3 : 1);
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

  test('is contributed into the Claude Code sidebar that holds the chat, only with pending changes', () => {
    const views = vscode.extensions.getExtension('MarqoChocolate.claude-review')!.packageJSON.contributes.views;
    assert.deepStrictEqual(
      [views['claude-sidebar-secondary'][0].id, views['claude-sidebar'][0].id],
      ['claudeReview.chatBar', 'claudeReview.chatBarPrimary'],
    );
    // Same condition Claude Code uses for its own chat view in each container: otherwise our view alone
    // makes the unused container (an extra "Claude Code" activity-bar icon) appear.
    const base = 'claudeReview.hasPending && claudeReview.claudeCodeInstalled';
    assert.strictEqual(views['claude-sidebar-secondary'][0].when, `${base} && !claude-code:doesNotSupportSecondarySidebar`);
    assert.strictEqual(views['claude-sidebar'][0].when, `${base} && claude-code:doesNotSupportSecondarySidebar`);
    for (const c of ['claude-sidebar-secondary', 'claude-sidebar']) assert.strictEqual(views[c][0].type, 'webview');
  });

  test('without the Claude Code extension the views stay hidden (no fallback into the Explorer)', () => {
    // The test host has no Claude Code extension, so the context key the views require is false here.
    assert.strictEqual(vscode.extensions.getExtension(CLAUDE_CODE_EXTENSION), undefined);
    assert.strictEqual(claudeCodeInstalled(), false);
  });

  test('a view hidden and shown again gets a fresh page with the current files', async () => {
    const api = await testApi();
    const visibility = new vscode.EventEmitter<void>();
    const disposed = new vscode.EventEmitter<void>();
    const posted: any[] = [];
    const view: any = {
      visible: true,
      onDidChangeVisibility: visibility.event,
      onDidDispose: disposed.event,
      webview: {
        options: {},
        html: '',
        cspSource: 'vscode-resource:',
        onDidReceiveMessage: () => ({ dispose() {} }),
        postMessage: async (m: unknown) => (posted.push(m), true),
      },
    };
    try {
      api.chatBar.resolveWebviewView(view);
      assert.match(view.webview.html, /No pending Claude changes\./);
      view.visible = false;
      visibility.fire();
      await simulateClaude('a.txt', '1\n', 'X\n');
      await waitFor(() => api.chatBar.body().includes('1 File<'));
      assert.strictEqual(posted.length, 0, 'nothing is posted to a hidden view');
      assert.match(view.webview.html, /No pending Claude changes\./);
      view.visible = true;
      visibility.fire();
      assert.match(view.webview.html, /1 File</);
      assert.match(view.webview.html, /<span class="name">a\.txt<\/span>/);
      // Keep File: resolves without writing a.txt (Undo would go through an editor buffer).
      api.chatBar.handle({ type: 'accept', folderKey: folderKey(), relPath: 'a.txt' });
      await waitFor(() => posted.some((m) => m.type === 'render' && m.body.includes('No pending Claude changes.')));
    } finally {
      disposed.fire();
      visibility.dispose();
      disposed.dispose();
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
