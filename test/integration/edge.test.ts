import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { captureBaseline } from '../../src/hook/capture';
import { writeState } from '../../src/hook/state';
import { storageDirFor } from '../../src/shared/paths';
import { retryTransient } from '../../src/shared/retry';
import { requireFocus } from './focus';

async function testApi(): Promise<any> {
  const ext = vscode.extensions.getExtension('MarqoChocolate.claude-review')!;
  return (await ext.activate())._test;
}

const wsDir = () => vscode.workspace.workspaceFolders![0].uri.fsPath;
const storage = () => storageDirFor(wsDir(), process.env);
const uri = (rel: string) => vscode.Uri.file(path.join(wsDir(), rel));
const read = (rel: string) => fs.readFileSync(path.join(wsDir(), rel), 'utf8');

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 8000): Promise<void> {
  const end = Date.now() + timeoutMs * (process.env.CI ? 3 : 1);
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > end) throw new Error('waitFor: timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** Claude Code + hooks: mark running, capture baseline, write the file, clear running. */
async function simulateClaude(rel: string, from: string | Buffer, to: string | Buffer): Promise<void> {
  const abs = path.join(wsDir(), rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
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

async function store(): Promise<any> {
  return [...(await testApi()).stores.values()][0];
}

async function fileOf(rel: string): Promise<any> {
  return (await store()).files.find((f: any) => f.relPath === rel);
}

async function hunksOf(rel: string): Promise<any[]> {
  return (await fileOf(rel))?.hunks ?? [];
}

async function loadDoc(rel: string): Promise<vscode.TextDocument> {
  const doc = await vscode.workspace.openTextDocument(uri(rel));
  await waitFor(() => doc.getText() === read(rel));
  return doc;
}

/** Make `doc` the active, focused editor so focus-routed commands (undo, revert) hit it. */
async function focusDoc(doc: vscode.TextDocument): Promise<void> {
  await vscode.window.showTextDocument(doc, { preview: false });
  await vscode.commands.executeCommand('workbench.action.focusActiveEditorGroup');
  await waitFor(() => vscode.window.activeTextEditor?.document === doc);
}

/** Undo in `doc` and wait for `expected` (LF-normalized); failure message names the focus state. */
async function undoAndExpect(doc: vscode.TextDocument, expected: string): Promise<void> {
  await waitFor(() => !doc.isDirty); // the reject's save has finished
  await focusDoc(doc);
  await vscode.commands.executeCommand('undo');
  try {
    await waitFor(() => doc.getText().replace(/\r\n/g, '\n') === expected, 3000);
  } catch {
    assert.fail(
      `undo did not restore ${JSON.stringify(expected)}; text=${JSON.stringify(doc.getText())} ` +
        `active=${vscode.window.activeTextEditor?.document.uri.fsPath} windowFocused=${vscode.window.state.focused}`,
    );
  }
}

/** Revert `doc` (focus-routed command) and wait until it is clean. */
async function revertDoc(doc: vscode.TextDocument): Promise<void> {
  await focusDoc(doc);
  await vscode.commands.executeCommand('workbench.action.files.revert');
  await waitFor(() => !doc.isDirty);
}

suite('edge cases', () => {
  setup(async () => {
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    const baselines = path.join(storage(), 'baselines');
    for (const name of fs.existsSync(baselines) ? fs.readdirSync(baselines) : []) {
      await retryTransient(async () => fs.rmSync(path.join(baselines, name), { force: true }));
    }
    await writeState(storage(), false);
    for (const f of ['a.txt', 'b.txt']) fs.writeFileSync(path.join(wsDir(), f), 'original\n');
    for (const s of (await testApi()).stores.values()) await s.refresh();
  });

  test('claude re-edits after partial accept', async () => {
    await simulateClaude('a.txt', '1\n2\n3\n4\n5\n', 'A\n2\n3\n4\nE\n');
    const [first] = await hunksOf('a.txt');
    await vscode.commands.executeCommand('claudeReview.acceptHunk', 'a.txt', first.id);
    assert.strictEqual((await hunksOf('a.txt')).length, 1);

    // Claude edits again: baseline is kept (hook only captures when none exists).
    await writeState(storage(), true);
    await captureBaseline(wsDir(), 'a.txt', process.env);
    fs.writeFileSync(path.join(wsDir(), 'a.txt'), 'A\n2\nC\n4\nE\n');
    await writeState(storage(), false);
    const s = await store();
    await waitFor(async () => (await s.refresh(), (await hunksOf('a.txt')).length === 2));
    const hunks = await hunksOf('a.txt');
    assert.deepStrictEqual(hunks.map((h: any) => h.curLines.join('')), ['C\n', 'E\n']);
    assert.ok(!hunks.some((h: any) => h.curLines.join('') === 'A\n'), 'accepted hunk is not shown again');
  });

  test('user edits pending file during review', async () => {
    await simulateClaude('a.txt', '1\n2\n3\n', 'X\n2\n3\n');
    const doc = await loadDoc('a.txt');
    await vscode.window.showTextDocument(doc);
    assert.strictEqual((await hunksOf('a.txt')).length, 1);
    const edit = new vscode.WorkspaceEdit();
    edit.replace(doc.uri, new vscode.Range(2, 0, 2, 1), 'Z');
    const w = vscode.window as any;
    const origErr = w.showErrorMessage;
    const errors: string[] = [];
    w.showErrorMessage = async (m: string) => void errors.push(m);
    try {
      assert.ok(await vscode.workspace.applyEdit(edit));
      await waitFor(async () => (await hunksOf('a.txt')).length === 2, 300);
      await new Promise((r) => setTimeout(r, 200));
    } finally {
      w.showErrorMessage = origErr;
    }
    assert.deepStrictEqual(errors, []);
    await revertDoc(doc);
  });

  test('dirty buffer on rejectFile', async function () {
    await requireFocus(this);
    await simulateClaude('a.txt', '1\n2\n', 'X\n2\n');
    const doc = await loadDoc('a.txt');
    await vscode.window.showTextDocument(doc);
    const edit = new vscode.WorkspaceEdit();
    edit.insert(doc.uri, doc.positionAt(doc.getText().length), 'user\n');
    assert.ok(await vscode.workspace.applyEdit(edit));
    assert.ok(doc.isDirty);
    await vscode.commands.executeCommand('claudeReview.rejectFile', 'a.txt');
    assert.strictEqual(read('a.txt'), '1\n2\n');
    assert.strictEqual(doc.getText().replace(/\r\n/g, '\n'), '1\n2\n');
    assert.ok(!doc.isDirty, 'buffer saved');
    await undoAndExpect(doc, 'X\n2\nuser\n');
    await revertDoc(doc);
  });

  test('crlf file through UI', async () => {
    await simulateClaude('a.txt', '1\r\n2\r\n3\r\n4\r\n', 'X\r\n2\r\n3\r\nY\r\n');
    const hunks = await hunksOf('a.txt');
    assert.strictEqual(hunks.length, 2);
    await vscode.commands.executeCommand('claudeReview.rejectHunk', 'a.txt', hunks[0].id);
    assert.deepStrictEqual(fs.readFileSync(path.join(wsDir(), 'a.txt')), Buffer.from('1\r\n2\r\n3\r\nY\r\n'));
  });

  test('path with spaces and unicode through UI', async () => {
    const rel = 'src/my file ü.ts';
    await simulateClaude(rel, 'let a = 1;\n', 'let a = 2;\n');
    assert.strictEqual((await hunksOf(rel)).length, 1);
    await vscode.commands.executeCommand('claudeReview.rejectFile', rel);
    assert.strictEqual(read(rel), 'let a = 1;\n');
    await waitFor(async () => !(await fileOf(rel)));
  });

  /** Hook captures "did not exist", then Claude creates the file. */
  async function simulateClaudeCreate(rel: string, content: string): Promise<void> {
    const abs = path.join(wsDir(), rel);
    fs.rmSync(abs, { force: true });
    await writeState(storage(), true);
    try {
      await captureBaseline(wsDir(), rel, process.env);
      fs.writeFileSync(abs, content);
    } finally {
      await writeState(storage(), false);
    }
    const api = await testApi();
    await waitFor(async () => {
      for (const s of api.stores.values()) await s.refresh();
      return [...api.stores.values()].some((s: any) => s.files.some((f: any) => f.relPath === rel));
    });
  }

  async function dirtyOpen(rel: string): Promise<vscode.TextDocument> {
    const doc = await loadDoc(rel);
    await vscode.window.showTextDocument(doc);
    const edit = new vscode.WorkspaceEdit();
    edit.insert(doc.uri, doc.positionAt(doc.getText().length), 'user\n');
    assert.ok(await vscode.workspace.applyEdit(edit));
    assert.ok(doc.isDirty);
    return doc;
  }

  async function assertNotResurrected(rel: string): Promise<void> {
    await vscode.commands.executeCommand('workbench.action.files.saveAll');
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(!fs.existsSync(path.join(wsDir(), rel)), `${rel} must stay deleted`);
    const open = vscode.workspace.textDocuments.filter((d) => d.uri.fsPath === path.join(wsDir(), rel));
    assert.ok(open.every((d) => !d.isDirty), 'no dirty document for the rejected file');
  }

  test('rejectFile of added file with dirty buffer does not resurrect it', async () => {
    await simulateClaudeCreate('new.txt', 'claude\n');
    await dirtyOpen('new.txt');
    const w = vscode.window as any;
    const orig = w.showWarningMessage;
    w.showWarningMessage = async (_m: string, _o: any, ...items: string[]) => items[0];
    try {
      await vscode.commands.executeCommand('claudeReview.rejectFile', 'new.txt');
    } finally {
      w.showWarningMessage = orig;
    }
    await assertNotResurrected('new.txt');
  });

  test('rejecting every hunk of added file with dirty buffer does not resurrect it', async () => {
    await simulateClaudeCreate('new.txt', 'claude\n');
    await dirtyOpen('new.txt');
    const s = await store();
    await waitFor(async () => (await s.refresh(), (await hunksOf('new.txt')).some((h: any) => h.curLines.join('').includes('user'))));
    const hunks = await hunksOf('new.txt');
    assert.ok(hunks.length >= 1);
    for (const h of hunks) {
      await vscode.commands.executeCommand('claudeReview.rejectHunk', 'new.txt', h.id);
    }
    await assertNotResurrected('new.txt');
  });

  test('utf-16 le file: rejectHunk keeps encoding and BOM', async () => {
    const enc = (t: string) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(t, 'utf16le')]);
    await simulateClaude('u16.txt', enc('1\r\n2\r\n3\r\n4\r\n'), enc('X\r\n2\r\n3\r\nY\r\n'));
    const hunks = await hunksOf('u16.txt');
    assert.strictEqual(hunks.length, 2);
    await vscode.commands.executeCommand('claudeReview.rejectHunk', 'u16.txt', hunks[0].id);
    assert.deepStrictEqual(fs.readFileSync(path.join(wsDir(), 'u16.txt')), enc('1\r\n2\r\n3\r\nY\r\n'));
  });
});
