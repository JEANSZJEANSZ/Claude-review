import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { StaleHunkError } from '../../src/core/apply';
import { captureBaseline } from '../../src/hook/capture';
import { writeState } from '../../src/hook/state';
import { storageDirFor } from '../../src/shared/paths';
import { retryTransient } from '../../src/shared/retry';
import { createVscodeIO } from '../../src/ui/vscodeIO';

const real = (p: string) => fs.realpathSync(p).toLowerCase();

async function testApi(): Promise<any> {
  const ext = vscode.extensions.getExtension('JEANSZJEANSZ.claude-reviewer')!;
  const exports = await ext.activate();
  return exports._test;
}

function wsDir(): string {
  return vscode.workspace.workspaceFolders![0].uri.fsPath;
}

function storage(): string {
  return storageDirFor(wsDir(), process.env);
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const end = Date.now() + timeoutMs * (process.env.CI ? 3 : 1);
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > end) throw new Error('waitFor: timed out');
    await new Promise((r) => setTimeout(r, 50));
  }
}

/**
 * Do what Claude Code + the hooks do: UserPromptSubmit marks running, PreToolUse captures the
 * baseline, the tool changes the file, Stop clears running. Without the running bracket a
 * refresh landing between capture and write sees baseline == current and (correctly) discards
 * the baseline, which made tests flaky.
 */
async function simulateClaude(opts: {
  modify?: string;
  create?: string;
  content?: string | Buffer;
}): Promise<void> {
  const ws = wsDir();
  await writeState(storage(), true);
  try {
    for (const rel of [opts.modify, opts.create]) {
      if (rel) await captureBaseline(ws, rel, process.env);
    }
    if (opts.modify) fs.writeFileSync(path.join(ws, opts.modify), opts.content ?? 'changed by claude\n');
    if (opts.create) fs.writeFileSync(path.join(ws, opts.create), 'brand new\n');
  } finally {
    await writeState(storage(), false);
  }
}

async function treeLabels(): Promise<string[]> {
  const tree = (await testApi()).tree as vscode.TreeDataProvider<string>;
  const out: string[] = [];
  const walk = async (el?: string) => {
    for (const child of (await tree.getChildren(el)) ?? []) {
      const item = await tree.getTreeItem(child);
      const label = typeof item.label === 'string' ? item.label : item.label?.label;
      out.push(label ?? '');
      await walk(child);
    }
  };
  await walk();
  return out;
}

async function decorationFor(rel: string): Promise<vscode.FileDecoration | undefined> {
  const deco = (await testApi()).decorations as vscode.FileDecorationProvider;
  const uri = vscode.Uri.file(path.join(wsDir(), rel));
  return (await deco.provideFileDecoration(uri, new vscode.CancellationTokenSource().token)) ?? undefined;
}

function read(rel: string): string {
  return fs.readFileSync(path.join(wsDir(), rel), 'utf8');
}

suite('review panel', () => {
  const w = vscode.window as any;

  suiteSetup(async () => {
    assert.ok(real(wsDir()).startsWith(real(os.tmpdir())), 'workspace must be under tmpdir');
    const home = process.env.CLAUDE_REVIEW_HOME;
    assert.ok(home && real(home).startsWith(real(os.tmpdir())), 'CLAUDE_REVIEW_HOME must be a temp dir');
    await testApi();
  });

  setup(async () => {
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    // Clear baseline files, never the baselines dir itself: the extension watches it, and on
    // Windows deleting a watched directory (or a file a refresh still holds open) fails with
    // EPERM / ENOTEMPTY. The product never deletes that dir either.
    const baselines = path.join(storage(), 'baselines');
    for (const name of fs.existsSync(baselines) ? fs.readdirSync(baselines) : []) {
      await retryTransient(async () => fs.rmSync(path.join(baselines, name), { force: true }));
    }
    await writeState(storage(), false);
    fs.writeFileSync(path.join(wsDir(), 'a.txt'), 'original\n');
    fs.rmSync(path.join(wsDir(), 'new.txt'), { force: true });
    fs.rmSync(path.join(wsDir(), 'mixed.txt'), { force: true });
    fs.rmSync(path.join(wsDir(), 'lf.txt'), { force: true });
    const api = await testApi();
    for (const s of api.stores.values()) await s.refresh();
    await waitFor(async () => (await treeLabels()).length === 0);
  });

  test('pending files appear in tree with A/M badges', async () => {
    await simulateClaude({ modify: 'a.txt', create: 'new.txt' });
    await waitFor(async () => {
      const l = await treeLabels();
      return l.includes('a.txt') && l.includes('new.txt');
    });
    assert.strictEqual((await decorationFor('new.txt'))?.badge, 'A');
    assert.strictEqual((await decorationFor('a.txt'))?.badge, 'M');
    assert.strictEqual((await decorationFor('README.md'))?.badge, undefined);
  });

  test('acceptAll clears the tree and keeps file contents', async () => {
    await simulateClaude({ modify: 'a.txt', create: 'new.txt' });
    await waitFor(async () => (await treeLabels()).length === 2);
    await vscode.commands.executeCommand('claudeReview.acceptAll');
    assert.deepStrictEqual(await treeLabels(), []);
    assert.strictEqual(read('a.txt'), 'changed by claude\n');
    assert.strictEqual(read('new.txt'), 'brand new\n');
  });

  test('rejectAll restores a.txt and deletes new.txt', async () => {
    await simulateClaude({ modify: 'a.txt', create: 'new.txt' });
    await waitFor(async () => (await treeLabels()).length === 2);
    const orig = w.showWarningMessage;
    const prompts: string[] = [];
    w.showWarningMessage = async (m: string, _o: unknown, ...items: string[]) => {
      prompts.push(m);
      return items[0];
    };
    try {
      await vscode.commands.executeCommand('claudeReview.rejectAll');
    } finally {
      w.showWarningMessage = orig;
    }
    assert.deepStrictEqual(prompts, ['Reject all changes in 2 files? Added files will be deleted.']);
    assert.deepStrictEqual(await treeLabels(), []);
    assert.strictEqual(read('a.txt'), 'original\n');
    assert.ok(!fs.existsSync(path.join(wsDir(), 'new.txt')));
  });

  test('rejectAll cancelled changes nothing', async () => {
    await simulateClaude({ modify: 'a.txt', create: 'new.txt' });
    await waitFor(async () => (await treeLabels()).length === 2);
    const orig = w.showWarningMessage;
    w.showWarningMessage = async () => undefined;
    try {
      await vscode.commands.executeCommand('claudeReview.rejectAll');
    } finally {
      w.showWarningMessage = orig;
    }
    assert.strictEqual((await treeLabels()).length, 2);
    assert.strictEqual(read('a.txt'), 'changed by claude\n');
  });

  test('status bar text shows counts', async () => {
    const sb = (await testApi()).statusBar;
    assert.strictEqual(sb.visible, false);
    await simulateClaude({ modify: 'a.txt', create: 'new.txt' });
    await waitFor(() => sb.text === '$(diff) Claude Reviewer: 2 files, 2 changes' && sb.visible);
    await writeState(storage(), true);
    await waitFor(() => sb.text === '$(sync~spin) Claude editing…' && sb.visible);
    await writeState(storage(), false);
    await waitFor(() => sb.text === '$(diff) Claude Reviewer: 2 files, 2 changes');
    await vscode.commands.executeCommand('claudeReview.acceptAll');
    assert.strictEqual(sb.visible, false);
  });

  test('commands refuse while Claude is running', async () => {
    await simulateClaude({ modify: 'a.txt' });
    await waitFor(async () => (await treeLabels()).length === 1);
    await writeState(storage(), true);
    const api = await testApi();
    await waitFor(() => [...api.stores.values()].every((s: any) => s.running));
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
      await writeState(storage(), false);
    }
    assert.strictEqual(errors.length, 1);
    assert.ok(errors[0].includes('Claude is still working'), errors[0]);
    assert.strictEqual(read('a.txt'), 'changed by claude\n');
  });

  test('vscodeIO refuses to write when the open document changed after read', async () => {
    const abs = path.join(wsDir(), 'a.txt');
    const doc = await vscode.workspace.openTextDocument(abs);
    await vscode.window.showTextDocument(doc);
    const io = createVscodeIO();
    await io.read(abs, { forWrite: true });
    const edit = new vscode.WorkspaceEdit();
    edit.insert(doc.uri, new vscode.Position(0, 0), 'user typing ');
    assert.ok(await vscode.workspace.applyEdit(edit));
    // A refresh-style read after the edit must not replace the op's stamp.
    await io.read(abs);
    await assert.rejects(io.write(abs, 'from store\n'), StaleHunkError);
    assert.strictEqual(read('a.txt'), 'original\n');
    assert.strictEqual(doc.getText(), 'user typing original\n');
    await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
  });

  test('vscodeIO: open document needs a forWrite stamp; fresh stamp writes', async () => {
    const abs = path.join(wsDir(), 'a.txt');
    const doc = await vscode.workspace.openTextDocument(abs);
    await vscode.window.showTextDocument(doc);
    const io = createVscodeIO();
    await io.read(abs); // refresh read: no stamp
    await assert.rejects(io.write(abs, 'from store\n'), StaleHunkError);
    await io.read(abs, { forWrite: true });
    await io.write(abs, 'from store\n');
    assert.strictEqual(read('a.txt'), 'from store\n');
    assert.ok(!doc.isDirty);
  });

  /** Open `rel`, wait until it shows `expected`, then type `typed` at the end (unsaved). */
  async function openAndType(rel: string, expected: string, typed: string): Promise<vscode.TextDocument> {
    const doc = await vscode.workspace.openTextDocument(path.join(wsDir(), rel));
    await vscode.window.showTextDocument(doc);
    const lf = (s: string) => s.replace(/\r\n/g, '\n');
    await waitFor(() => lf(doc.getText()) === lf(expected));
    const edit = new vscode.WorkspaceEdit();
    edit.insert(doc.uri, doc.positionAt(doc.getText().length), typed);
    assert.ok(await vscode.workspace.applyEdit(edit));
    assert.ok(doc.isDirty);
    return doc;
  }

  test('rejectHunk uses the dirty buffer and keeps the unsaved line', async () => {
    fs.writeFileSync(path.join(wsDir(), 'lf.txt'), 'l1\nl2\nl3\n');
    await simulateClaude({ modify: 'lf.txt', content: 'l1\nL2\nl3\n' });
    const doc = await openAndType('lf.txt', 'l1\nL2\nl3\n', 'user\n');
    const api = await testApi();
    const store = [...api.stores.values()][0];
    await store.refresh();
    const f = store.files.find((x: any) => x.relPath === 'lf.txt');
    const hunk = f.hunks.find((h: any) => h.curLines.join('') === 'L2\n');
    assert.ok(hunk, 'Claude hunk computed against the buffer');
    await store.rejectHunk('lf.txt', hunk.id);
    assert.strictEqual(read('lf.txt'), 'l1\nl2\nl3\nuser\n');
    assert.strictEqual(doc.getText(), 'l1\nl2\nl3\nuser\n');
    assert.ok(!doc.isDirty);
  });

  test('rejectFile on a dirty buffer restores the baseline and saves', async () => {
    fs.writeFileSync(path.join(wsDir(), 'lf.txt'), 'l1\nl2\nl3\n');
    await simulateClaude({ modify: 'lf.txt', content: 'l1\nL2\nl3\n' });
    const doc = await openAndType('lf.txt', 'l1\nL2\nl3\n', 'user\n');
    await waitFor(async () => (await treeLabels()).includes('lf.txt'));
    await vscode.commands.executeCommand('claudeReview.rejectFile', 'lf.txt');
    assert.strictEqual(read('lf.txt'), 'l1\nl2\nl3\n');
    assert.strictEqual(doc.getText(), 'l1\nl2\nl3\n');
    assert.ok(!doc.isDirty);
    assert.deepStrictEqual(await treeLabels(), []);
  });

  test('rejectFile on a dirty buffer with mixed-EOL baseline: byte-exact, doc clean', async () => {
    const abs = path.join(wsDir(), 'mixed.txt');
    fs.writeFileSync(abs, 'a\r\nb\nc\r\n');
    await simulateClaude({ modify: 'mixed.txt', content: 'a\r\nB\nc\r\n' });
    const doc = await openAndType('mixed.txt', 'a\r\nB\nc\r\n', 'user');
    await waitFor(async () => (await treeLabels()).includes('mixed.txt'));
    await vscode.commands.executeCommand('claudeReview.rejectFile', 'mixed.txt');
    assert.strictEqual(fs.readFileSync(abs, 'latin1'), 'a\r\nb\nc\r\n');
    await waitFor(() => !doc.isDirty && !doc.getText().includes('user'));
  });

  test('rejectFile with the file open and dirty-free keeps bytes exact (LF, edit+save path)', async () => {
    const abs = path.join(wsDir(), 'lf.txt');
    fs.writeFileSync(abs, 'one\ntwo\n');
    const doc = await vscode.workspace.openTextDocument(abs);
    await vscode.window.showTextDocument(doc);
    await simulateClaude({ modify: 'lf.txt', content: 'one\nTWO\n' });
    await waitFor(async () => (await treeLabels()).includes('lf.txt'));
    await vscode.commands.executeCommand('claudeReview.rejectFile', 'lf.txt');
    assert.strictEqual(read('lf.txt'), 'one\ntwo\n');
    await waitFor(() => doc.getText() === 'one\ntwo\n' && !doc.isDirty);
  });

  test('rejectFile keeps mixed line endings byte-exact with the file open', async () => {
    const abs = path.join(wsDir(), 'mixed.txt');
    fs.writeFileSync(abs, 'a\r\nb\nc\r\n');
    const doc = await vscode.workspace.openTextDocument(abs);
    await vscode.window.showTextDocument(doc);
    await simulateClaude({ modify: 'mixed.txt', content: 'a\r\nB\nc\r\n' });
    await waitFor(async () => (await treeLabels()).includes('mixed.txt'));
    await vscode.commands.executeCommand('claudeReview.rejectFile', 'mixed.txt');
    assert.strictEqual(fs.readFileSync(abs, 'latin1'), 'a\r\nb\nc\r\n');
    assert.ok(!doc.isDirty);
  });

  test('rejectFile on an added file asks first', async () => {
    await simulateClaude({ create: 'new.txt' });
    await waitFor(async () => (await treeLabels()).includes('new.txt'));
    // The "not running" state can land after the tree shows the file: wait for it, or rejectFile is refused.
    await waitFor(async () => (await testApi()).statusBar.text === '$(diff) Claude Reviewer: 1 file, 1 change');
    const orig = w.showWarningMessage;
    const prompts: string[] = [];
    let answer: 'yes' | 'no' = 'no';
    w.showWarningMessage = async (m: string, o: any, ...items: string[]) => {
      prompts.push(m);
      assert.strictEqual(o?.modal, true);
      return answer === 'yes' ? items[0] : undefined;
    };
    try {
      await vscode.commands.executeCommand('claudeReview.rejectFile', 'new.txt');
      assert.ok(fs.existsSync(path.join(wsDir(), 'new.txt')));
      answer = 'yes';
      await vscode.commands.executeCommand('claudeReview.rejectFile', 'new.txt');
    } finally {
      w.showWarningMessage = orig;
    }
    assert.strictEqual(prompts.length, 2);
    assert.ok(!fs.existsSync(path.join(wsDir(), 'new.txt')));
    assert.deepStrictEqual(await treeLabels(), []);
  });
});
