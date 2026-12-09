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
const uri = (rel: string) => vscode.Uri.file(path.join(wsDir(), rel));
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
    return [...api.stores.values()].some((s: any) => s.files.some((f: any) => f.relPath === rel));
  });
}

async function focusDoc(doc: vscode.TextDocument): Promise<void> {
  await vscode.window.showTextDocument(doc, { preview: false });
  await vscode.commands.executeCommand('workbench.action.focusActiveEditorGroup');
  await waitFor(() => vscode.window.activeTextEditor?.document === doc);
}

const hints = (rel: string) =>
  vscode.commands.executeCommand<vscode.InlayHint[]>('vscode.executeInlayHintProvider', uri(rel), new vscode.Range(0, 0, 50, 0));
const lenses = (rel: string) => vscode.commands.executeCommand<vscode.CodeLens[]>('vscode.executeCodeLensProvider', uri(rel));
const parts = (h: vscode.InlayHint) => h.label as vscode.InlayHintLabelPart[];
const text = (h: vscode.InlayHint) => parts(h).map((p) => p.value).join('');

suite('keep/undo chips', () => {
  const w = vscode.window as any;

  setup(async () => {
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    const baselines = path.join(storage(), 'baselines');
    for (const name of fs.existsSync(baselines) ? fs.readdirSync(baselines) : []) {
      await retryTransient(async () => fs.rmSync(path.join(baselines, name), { force: true }));
    }
    await writeState(storage(), false);
    for (const f of ['a.txt', 'b.txt']) fs.writeFileSync(path.join(wsDir(), f), 'original\n');
    const api = await testApi();
    for (const s of api.stores.values()) await s.refresh();
  });

  teardown(async () => {
    await vscode.workspace.getConfiguration('claudeReview').update('controls', undefined, vscode.ConfigurationTarget.Workspace);
    await vscode.workspace.getConfiguration('editor').update('inlayHints.enabled', undefined, vscode.ConfigurationTarget.Workspace);
    await writeState(storage(), false);
  });

  test('one hint per hunk with Undo/Keep commands, key text and tooltips; deleted-only hunk goes one line below', async () => {
    await simulateClaude('a.txt', '1\n2\n3\n4\n5\n', 'X\n2\n3\nY\nY2\n');
    await simulateClaude('b.txt', '1\n2\n3\n', '1\n3\n');
    const a = await hints('a.txt');
    assert.deepStrictEqual(a.map((h) => h.position.line), [0, 4]);
    for (const h of a) {
      assert.strictEqual(text(h), 'Undo Ctrl+Alt+N Keep Ctrl+Alt+Y');
      const cmds = parts(h).filter((p) => p.command);
      assert.deepStrictEqual(cmds.map((p) => p.command!.command), ['claudeReview.rejectHunk', 'claudeReview.acceptHunk']);
      assert.deepStrictEqual(cmds.map((p) => p.tooltip), ['Reject this change', 'Accept this change']);
      assert.strictEqual(cmds[0].command!.arguments![0], 'a.txt');
      assert.strictEqual(cmds[0].command!.arguments![2], folderKey());
      assert.deepStrictEqual(cmds[0].command!.arguments, cmds[1].command!.arguments);
    }
    const b = await hints('b.txt');
    assert.deepStrictEqual(b.map((h) => h.position.line), [1]); // '2' deleted: line after
  });

  test('no hints for a non-pending file or while Claude is running', async () => {
    assert.strictEqual((await hints('a.txt')).length, 0);
    await simulateClaude('a.txt', '1\n2\n', 'X\n2\n');
    assert.strictEqual((await hints('a.txt')).length, 1);
    await writeState(storage(), true);
    const s: any = [...(await testApi()).stores.values()][0];
    await waitFor(async () => (await s.refresh(), s.running));
    assert.strictEqual((await hints('a.txt')).length, 0);
    assert.strictEqual((await lenses('a.txt')).length, 0);
  });

  test('chip click from the review editor accepts the hunk and auto-advances; counter updates', async () => {
    const api = await testApi();
    await simulateClaude('a.txt', '1\n2\n3\n4\n5\n6\n7\n', 'X\n2\n3\nY\nY2\n5\n6\nZ\n');
    await vscode.commands.executeCommand('claudeReview.openFile', 'a.txt');
    await waitFor(() => vscode.window.activeTextEditor?.document.uri.fsPath === uri('a.txt').fsPath);
    const doc = vscode.window.activeTextEditor!.document;
    await focusDoc(doc);
    vscode.window.activeTextEditor!.selection = new vscode.Selection(0, 0, 0, 0);
    await waitFor(() => api.position.text === 'Claude 1/3');
    const h = (await hints('a.txt'))[1];
    const c = parts(h)[2].command!;
    await vscode.commands.executeCommand(c.command, ...c.arguments!);
    await waitFor(() => vscode.window.activeTextEditor?.selection.active.line === 7);
    await waitFor(() => api.position.text === 'Claude 2/2');
    assert.strictEqual((await hints('a.txt')).length, 2);
  });

  test('status item spans files, follows the cursor, hides when nothing is pending', async () => {
    const api = await testApi();
    assert.strictEqual(api.position.visible, false);
    await simulateClaude('a.txt', '1\n2\n3\n4\n', 'X\n2\n3\nY\n');
    await simulateClaude('b.txt', '1\n2\n', '1\nZ\n');
    await vscode.commands.executeCommand('claudeReview.openFile', 'b.txt');
    await waitFor(() => vscode.window.activeTextEditor?.document.uri.fsPath === uri('b.txt').fsPath);
    await focusDoc(vscode.window.activeTextEditor!.document);
    await waitFor(() => api.position.text === 'Claude 3/3');
    assert.strictEqual(api.position.command, 'claudeReview.nextHunk');
    vscode.window.activeTextEditor!.selection = new vscode.Selection(0, 0, 0, 0);
    await waitFor(() => api.position.text === 'Claude 3/3'); // nearest hunk at/below line 0 is b's only hunk
    await vscode.commands.executeCommand('claudeReview.acceptFile', uri('a.txt'));
    await vscode.commands.executeCommand('claudeReview.acceptFile', uri('b.txt'));
    await waitFor(() => api.position.visible === false);
  });

  test('title buttons: prev, next, Undo All, Keep All while the file has hunks', async () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '../../../package.json'), 'utf8'));
    const when = 'claudeReview.fileHasHunks && !claudeReview.running';
    const title: any[] = pkg.contributes.menus['editor/title'];
    const titleOf = (id: string) => pkg.contributes.commands.find((c: any) => c.command === id)?.title;
    const buttons = ['claudeReview.prevHunk', 'claudeReview.nextHunk', 'claudeReview.undoAll', 'claudeReview.keepAll'];
    for (const id of buttons) assert.strictEqual(title.find((m) => m.command === id)?.when, when, id);
    assert.deepStrictEqual(buttons.slice(2).map(titleOf), ['Undo All', 'Keep All']);
    assert.strictEqual(pkg.contributes.commands.find((c: any) => c.command === 'claudeReview.rejectAll').title, 'Reject All');
  });

  test('Keep All / Undo All title commands act on every pending file', async () => {
    await simulateClaude('a.txt', '1\n2\n', 'X\n2\n');
    await simulateClaude('b.txt', '1\n2\n', '1\nY\n');
    await vscode.commands.executeCommand('claudeReview.keepAll');
    await waitFor(async () => [...(await testApi()).stores.values()].every((s: any) => s.files.length === 0));
    assert.strictEqual(fs.readFileSync(path.join(wsDir(), 'a.txt'), 'utf8'), 'X\n2\n');
    await simulateClaude('a.txt', '1\n2\n', 'X\n2\n');
    const orig = w.showWarningMessage;
    w.showWarningMessage = async () => 'Reject All';
    try {
      await vscode.commands.executeCommand('claudeReview.undoAll');
      await waitFor(() => fs.readFileSync(path.join(wsDir(), 'a.txt'), 'utf8').replace(/\r\n/g, '\n') === '1\n2\n');
    } finally {
      w.showWarningMessage = orig;
    }
  });

  test('controls=codelens shows lenses and no chips; switching back needs no reload', async () => {
    await simulateClaude('a.txt', '1\n2\n3\n4\n', 'X\n2\n3\nY\n');
    assert.strictEqual((await hints('a.txt')).length, 2);
    assert.strictEqual((await lenses('a.txt')).length, 0);
    await vscode.workspace.getConfiguration('claudeReview').update('controls', 'codelens', vscode.ConfigurationTarget.Workspace);
    await waitFor(async () => (await hints('a.txt')).length === 0 && (await lenses('a.txt')).length === 4);
    await vscode.workspace.getConfiguration('claudeReview').update('controls', 'chips', vscode.ConfigurationTarget.Workspace);
    await waitFor(async () => (await hints('a.txt')).length === 2 && (await lenses('a.txt')).length === 0);
  });

  test('editor.inlayHints.enabled off / offUnlessPressed falls back to lenses; on / onUnlessPressed keeps chips', async () => {
    await simulateClaude('a.txt', '1\n2\n3\n4\n', 'X\n2\n3\nY\n');
    const ed = vscode.workspace.getConfiguration('editor');
    for (const v of ['off', 'offUnlessPressed']) {
      await ed.update('inlayHints.enabled', v, vscode.ConfigurationTarget.Workspace);
      await waitFor(async () => (await hints('a.txt')).length === 0 && (await lenses('a.txt')).length === 4);
    }
    for (const v of ['on', 'onUnlessPressed']) {
      await ed.update('inlayHints.enabled', v, vscode.ConfigurationTarget.Workspace);
      await waitFor(async () => (await hints('a.txt')).length === 2 && (await lenses('a.txt')).length === 0);
    }
  });

  test('hover links stay under chips', async () => {
    await simulateClaude('a.txt', '1\n2\n', 'X\n2\n');
    const hov = await vscode.commands.executeCommand<vscode.Hover[]>('vscode.executeHoverProvider', uri('a.txt'), new vscode.Position(0, 0));
    assert.ok(hov.some((x) => x.contents.some((c) => String((c as vscode.MarkdownString).value).includes('claudeReview.acceptHunk'))));
  });
});
