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

const lenses = (rel: string) => vscode.commands.executeCommand<vscode.CodeLens[]>('vscode.executeCodeLensProvider', uri(rel));
const pills = async (rel: string): Promise<{ line: number; undo: string; keep: string }[]> => (await testApi()).controls.pillsFor(uri(rel));
const bars = async (rel: string): Promise<{ line: number; label: string; thread: vscode.CommentThread }[]> =>
  (await testApi()).controls.barsFor(uri(rel));

/** Open a file's review tab (pills and bars only exist for visible editors). */
async function openReview(rel: string): Promise<vscode.TextDocument> {
  await vscode.commands.executeCommand('claudeReview.openFile', rel);
  await waitFor(() => vscode.window.activeTextEditor?.document.uri.fsPath === uri(rel).fsPath);
  return vscode.window.activeTextEditor!.document;
}

suite('keep/undo pills and click bar', () => {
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
    await writeState(storage(), false);
  });

  test('one pill pair and one click bar per hunk, on its last line; deleted-only hunk goes one line below', async () => {
    await vscode.workspace.getConfiguration('claudeReview').update('controls', 'pillsAndBar', vscode.ConfigurationTarget.Workspace);
    await simulateClaude('a.txt', '1\n2\n3\n4\n5\n', 'X\n2\n3\nY\nY2\n');
    await openReview('a.txt');
    await waitFor(async () => (await pills('a.txt')).length === 2);
    assert.deepStrictEqual(await pills('a.txt'), [
      { line: 0, undo: 'Undo Ctrl+Alt+N', keep: 'Keep Ctrl+Alt+Y' },
      { line: 4, undo: 'Undo Ctrl+Alt+N', keep: 'Keep Ctrl+Alt+Y' },
    ]);
    const a = await bars('a.txt');
    assert.deepStrictEqual(a.map((b) => [b.line, b.label]), [[0, 'Claude change 1/2'], [4, 'Claude change 2/2']]);
    assert.strictEqual(a[0].thread.contextValue, 'claudeHunk');
    assert.strictEqual(a[0].thread.canReply, false);
    await simulateClaude('b.txt', '1\n2\n3\n', '1\n3\n');
    await openReview('b.txt');
    await waitFor(async () => (await pills('b.txt')).length === 1);
    assert.strictEqual((await pills('b.txt'))[0].line, 1); // '2' deleted: line after
  });

  test('EOF deletion puts the controls on the last real line, not the empty trailing line', async () => {
    await simulateClaude('a.txt', '1\n2\n3\n', '1\n2\n');
    await openReview('a.txt');
    await waitFor(async () => (await pills('a.txt')).length === 1);
    assert.strictEqual((await pills('a.txt'))[0].line, 1);
  });

  test('no pills or bars for a non-pending file or while Claude is running', async () => {
    await vscode.workspace.getConfiguration('claudeReview').update('controls', 'pillsAndBar', vscode.ConfigurationTarget.Workspace);
    fs.writeFileSync(path.join(wsDir(), 'a.txt'), '1\n2\n');
    await focusDoc(await vscode.workspace.openTextDocument(uri('a.txt')));
    assert.strictEqual((await pills('a.txt')).length, 0);
    await simulateClaude('a.txt', '1\n2\n', 'X\n2\n');
    await openReview('a.txt');
    await waitFor(async () => (await pills('a.txt')).length === 1 && (await bars('a.txt')).length === 1);
    await writeState(storage(), true);
    const s: any = [...(await testApi()).stores.values()][0];
    await waitFor(async () => (await s.refresh(), s.running));
    await waitFor(async () => (await pills('a.txt')).length === 0 && (await bars('a.txt')).length === 0);
    assert.strictEqual((await lenses('a.txt')).length, 0);
  });

  test('Keep on the click bar accepts the hunk and auto-advances; counter updates', async () => {
    await vscode.workspace.getConfiguration('claudeReview').update('controls', 'pillsAndBar', vscode.ConfigurationTarget.Workspace);
    const api = await testApi();
    await simulateClaude('a.txt', '1\n2\n3\n4\n5\n6\n7\n', 'X\n2\n3\nY\nY2\n5\n6\nZ\n');
    const doc = await openReview('a.txt');
    await focusDoc(doc);
    vscode.window.activeTextEditor!.selection = new vscode.Selection(0, 0, 0, 0);
    await waitFor(() => api.position.text === 'Claude 1/3');
    await waitFor(async () => (await bars('a.txt')).length === 3);
    const middle = (await bars('a.txt'))[1].thread;
    await vscode.commands.executeCommand('claudeReview.keepThread', middle);
    await waitFor(() => fs.readFileSync(path.join(wsDir(), 'a.txt'), 'utf8').length > 0 && api.position.text === 'Claude 2/2');
    await waitFor(() => vscode.window.activeTextEditor?.selection.active.line === 7);
    await waitFor(async () => (await bars('a.txt')).map((b) => b.label).join() === 'Claude change 1/2,Claude change 2/2');
  });

  test('Undo on the click bar rejects the hunk', async () => {
    await vscode.workspace.getConfiguration('claudeReview').update('controls', 'pillsAndBar', vscode.ConfigurationTarget.Workspace);
    await simulateClaude('a.txt', '1\n2\n', 'X\n2\n');
    await focusDoc(await openReview('a.txt'));
    await waitFor(async () => (await bars('a.txt')).length === 1);
    await vscode.commands.executeCommand('claudeReview.undoThread', (await bars('a.txt'))[0].thread);
    await waitFor(() => fs.readFileSync(path.join(wsDir(), 'a.txt'), 'utf8').replace(/\r\n/g, '\n') === '1\n2\n');
    await waitFor(async () => (await bars('a.txt')).length === 0);
  });

  test('click-bar buttons are contributed for our threads only and hidden from the palette', async () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '../../../package.json'), 'utf8'));
    const menu: any[] = pkg.contributes.menus['comments/commentThread/title'];
    assert.deepStrictEqual(menu.map((m) => [m.command, m.group]), [['claudeReview.undoThread', 'inline@1'], ['claudeReview.keepThread', 'inline@2']]);
    for (const m of menu) assert.strictEqual(m.when, 'commentController == claudeReview && commentThread == claudeHunk');
    const palette: any[] = pkg.contributes.menus.commandPalette;
    for (const id of ['claudeReview.undoThread', 'claudeReview.keepThread']) assert.strictEqual(palette.find((m) => m.command === id)?.when, 'false');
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

  test('controls=codelens shows lenses and no pills or bars; switching back needs no reload', async () => {
    await vscode.workspace.getConfiguration('claudeReview').update('controls', 'pillsAndBar', vscode.ConfigurationTarget.Workspace);
    await simulateClaude('a.txt', '1\n2\n3\n4\n', 'X\n2\n3\nY\n');
    await openReview('a.txt');
    await waitFor(async () => (await pills('a.txt')).length === 2);
    assert.strictEqual((await lenses('a.txt')).length, 0);
    await vscode.workspace.getConfiguration('claudeReview').update('controls', 'codelens', vscode.ConfigurationTarget.Workspace);
    await waitFor(async () => (await pills('a.txt')).length === 0 && (await bars('a.txt')).length === 0 && (await lenses('a.txt')).length === 4);
    await vscode.workspace.getConfiguration('claudeReview').update('controls', 'pillsAndBar', vscode.ConfigurationTarget.Workspace);
    await waitFor(async () => (await pills('a.txt')).length === 2 && (await bars('a.txt')).length === 2 && (await lenses('a.txt')).length === 0);
    await vscode.workspace.getConfiguration('claudeReview').update('controls', 'pills', vscode.ConfigurationTarget.Workspace);
    await waitFor(async () => (await pills('a.txt')).length === 2 && (await bars('a.txt')).length === 0);
  });

  test('hover links stay with pills', async () => {
    await simulateClaude('a.txt', '1\n2\n', 'X\n2\n');
    const hov = await vscode.commands.executeCommand<vscode.Hover[]>('vscode.executeHoverProvider', uri('a.txt'), new vscode.Position(0, 0));
    assert.ok(hov.some((x) => x.contents.some((c) => String((c as vscode.MarkdownString).value).includes('claudeReview.acceptHunk'))));
  });
});
