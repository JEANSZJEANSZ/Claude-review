import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { captureBaseline } from '../../src/hook/capture';
import { writeState } from '../../src/hook/state';
import { storageDirFor } from '../../src/shared/paths';
import { retryTransient } from '../../src/shared/retry';

async function testApi(): Promise<any> {
  const ext = vscode.extensions.getExtension('local.claude-review')!;
  return (await ext.activate())._test;
}

const wsDir = () => vscode.workspace.workspaceFolders![0].uri.fsPath;
const storage = () => storageDirFor(wsDir(), process.env);
const uri = (rel: string) => vscode.Uri.file(path.join(wsDir(), rel));
const read = (rel: string) => fs.readFileSync(path.join(wsDir(), rel), 'utf8');

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 8000): Promise<void> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > end) throw new Error('waitFor: timed out');
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** Claude Code + hooks: mark running, capture baseline, change the file, clear running. */
async function simulateClaude(opts: { modify?: string; delete?: string; from?: string; to?: string }): Promise<void> {
  const rel = (opts.modify ?? opts.delete)!;
  const abs = path.join(wsDir(), rel);
  if (opts.from !== undefined) fs.writeFileSync(abs, opts.from);
  await writeState(storage(), true);
  try {
    await captureBaseline(wsDir(), rel, process.env);
    if (opts.delete) fs.rmSync(abs);
    else fs.writeFileSync(abs, opts.to ?? '');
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

async function hunksOf(rel: string): Promise<any[]> {
  return (await store()).files.find((f: any) => f.relPath === rel)?.hunks ?? [];
}

/** Open a document and wait until it shows what is on disk (a cached document may still be stale). */
async function loadDoc(rel: string): Promise<vscode.TextDocument> {
  const doc = await vscode.workspace.openTextDocument(uri(rel));
  await waitFor(() => doc.getText() === read(rel));
  return doc;
}

async function openText(rel: string, line = 0): Promise<vscode.TextEditor> {
  const doc = await loadDoc(rel);
  const ed = await vscode.window.showTextDocument(doc);
  ed.selection = new vscode.Selection(line, 0, line, 0);
  return ed;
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

suite('hunk review', () => {
  const w = vscode.window as any;

  setup(async () => {
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    const baselines = path.join(storage(), 'baselines');
    for (const name of fs.existsSync(baselines) ? fs.readdirSync(baselines) : []) {
      await retryTransient(async () => fs.rmSync(path.join(baselines, name), { force: true }));
    }
    await vscode.workspace.getConfiguration('claudeReview').update('controls', undefined, vscode.ConfigurationTarget.Workspace);
    await writeState(storage(), false);
    for (const f of ['a.txt', 'b.txt']) fs.writeFileSync(path.join(wsDir(), f), 'original\n');
    const api = await testApi();
    for (const s of api.stores.values()) await s.refresh();
  });

  test('one CodeLens pair per hunk, below the hunk (above at EOF)', async () => {
    await vscode.workspace.getConfiguration('claudeReview').update('controls', 'codelens', vscode.ConfigurationTarget.Workspace);
    await simulateClaude({ modify: 'a.txt', from: '1\n2\n3\n4\n', to: 'X\n2\n3\nY\n' });
    await loadDoc('a.txt');
    const lenses = await vscode.commands.executeCommand<vscode.CodeLens[]>('vscode.executeCodeLensProvider', uri('a.txt'));
    assert.strictEqual(lenses.length, 2 * 2);
    assert.deepStrictEqual(
      lenses.map((l) => l.range.start.line),
      [1, 1, 3, 3],
    );
    assert.deepStrictEqual(
      lenses.map((l) => l.command?.title),
      ['$(check) Accept', '$(close) Reject', '$(check) Accept', '$(close) Reject'],
    );
    await vscode.workspace.getConfiguration('claudeReview').update('controls', undefined, vscode.ConfigurationTarget.Workspace);
  });

  test('hover on a changed line offers trusted Accept/Reject links', async () => {
    await simulateClaude({ modify: 'a.txt', from: '1\n2\n', to: 'X\n2\n' });
    await loadDoc('a.txt');
    const hovers = await vscode.commands.executeCommand<vscode.Hover[]>('vscode.executeHoverProvider', uri('a.txt'), new vscode.Position(0, 0));
    const text = hovers.flatMap((h) => h.contents).map((c) => (c as vscode.MarkdownString).value).join('\n');
    assert.ok(text.includes('command:claudeReview.acceptHunk?'), text);
    assert.ok(text.includes('command:claudeReview.rejectHunk?'), text);
  });

  test('rejectHunk at cursor restores only that hunk', async () => {
    await simulateClaude({ modify: 'a.txt', from: '1\n2\n3\n4\n', to: 'X\n2\n3\nY\n' });
    await openText('a.txt', 0);
    await vscode.commands.executeCommand('claudeReview.rejectHunk');
    assert.strictEqual(read('a.txt'), '1\n2\n3\nY\n');
    assert.strictEqual((await hunksOf('a.txt')).length, 1);
  });

  test('no-arg rejectHunk with the cursor on a hunk\'s lens line rejects that hunk', async () => {
    await simulateClaude({ modify: 'a.txt', from: '1\n2\n3\n4\n', to: 'X\n2\n3\n4\n' });
    await openText('a.txt', 1);
    await vscode.commands.executeCommand('claudeReview.rejectHunk');
    assert.strictEqual(read('a.txt'), '1\n2\n3\n4\n');
  });

  test('pure deletion: cursor on the lens line rejects it', async () => {
    await simulateClaude({ modify: 'a.txt', from: '1\n2\n3\n', to: '1\n3\n' });
    await openText('a.txt', 1);
    await vscode.commands.executeCommand('claudeReview.rejectHunk');
    assert.strictEqual(read('a.txt'), '1\n2\n3\n');
  });

  test('no-arg rejectHunk with the cursor below the last hunk does nothing', async () => {
    await simulateClaude({ modify: 'a.txt', from: '1\n2\n3\n', to: 'X\n2\n3\n' });
    await openText('a.txt', 2);
    const orig = w.showInformationMessage;
    const infos: string[] = [];
    w.showInformationMessage = async (m: string) => void infos.push(m);
    try {
      await vscode.commands.executeCommand('claudeReview.rejectHunk');
    } finally {
      w.showInformationMessage = orig;
    }
    assert.deepStrictEqual(infos, ['No pending Claude hunk here.']);
    assert.strictEqual(read('a.txt'), 'X\n2\n3\n');
  });

  test('rejectHunk with a stale hunk id changes nothing and shows the stale message', async () => {
    await simulateClaude({ modify: 'a.txt', from: '1\n2\n', to: 'X\n2\n' });
    const ed = await openText('a.txt', 0);
    const [hunk] = await hunksOf('a.txt');
    const edit = new vscode.WorkspaceEdit();
    edit.replace(ed.document.uri, new vscode.Range(0, 0, 0, 1), 'Z');
    assert.ok(await vscode.workspace.applyEdit(edit));
    const orig = w.showErrorMessage;
    const errors: string[] = [];
    w.showErrorMessage = async (m: string) => void errors.push(m);
    try {
      await vscode.commands.executeCommand('claudeReview.rejectHunk', 'a.txt', hunk.id);
      assert.deepStrictEqual(errors, ['The file changed since this view was computed. Review refreshed; try again.']);
      assert.strictEqual(read('a.txt'), 'X\n2\n');
      assert.strictEqual(ed.document.getText().replace(/\r\n/g, '\n'), 'Z\n2\n');
    } finally {
      w.showErrorMessage = orig;
      await revertDoc(ed.document);
    }
  });

  test('acceptHunk then nextHunk moves cursor to remaining hunk', async () => {
    await simulateClaude({ modify: 'a.txt', from: '1\n2\n3\n4\n', to: 'X\n2\n3\nY\n' });
    await vscode.commands.executeCommand('claudeReview.openFile', 'a.txt');
    await waitFor(() => vscode.window.activeTextEditor?.document.uri.scheme === 'file');
    const ed = vscode.window.activeTextEditor!;
    ed.selection = new vscode.Selection(0, 0, 0, 0);
    await vscode.commands.executeCommand('claudeReview.acceptHunk');
    assert.strictEqual((await hunksOf('a.txt')).length, 1);
    assert.strictEqual(read('a.txt'), 'X\n2\n3\nY\n');
    await waitFor(() => vscode.window.activeTextEditor?.selection.active.line === 3);
    ed.selection = new vscode.Selection(0, 0, 0, 0);
    await vscode.commands.executeCommand('claudeReview.nextHunk');
    assert.strictEqual(vscode.window.activeTextEditor?.selection.active.line, 3);
  });

  test('nextHunk past the last hunk jumps to the first hunk of the next pending file', async () => {
    await simulateClaude({ modify: 'a.txt', from: '1\n2\n', to: 'X\n2\n' });
    await simulateClaude({ modify: 'b.txt', from: '1\n2\n', to: '1\nY\n' });
    await openText('a.txt', 0);
    await vscode.commands.executeCommand('claudeReview.nextHunk');
    await waitFor(() => vscode.window.activeTextEditor?.document.uri.fsPath === uri('b.txt').fsPath);
    await waitFor(() => vscode.window.activeTextEditor?.selection.active.line === 1);
  });

  test('reject on dirty buffer uses buffer text and keeps user edit elsewhere', async () => {
    await simulateClaude({ modify: 'a.txt', from: '1\n2\n3\n4\n', to: 'X\n2\n3\nY\n' });
    const ed = await openText('a.txt', 0);
    await waitFor(() => ed.document.getText().replace(/\r\n/g, '\n') === 'X\n2\n3\nY\n');
    const edit = new vscode.WorkspaceEdit();
    edit.insert(ed.document.uri, ed.document.positionAt(ed.document.getText().length), 'user\n');
    assert.ok(await vscode.workspace.applyEdit(edit));
    await vscode.commands.executeCommand('claudeReview.rejectHunk');
    assert.strictEqual(read('a.txt'), '1\n2\n3\nY\nuser\n');
  });

  test('Ctrl+Z after reject restores Claude version', async () => {
    await simulateClaude({ modify: 'a.txt', from: '1\n2\n', to: 'X\n2\n' });
    const ed = await openText('a.txt', 0);
    await vscode.commands.executeCommand('claudeReview.rejectHunk');
    assert.strictEqual(read('a.txt'), '1\n2\n');
    await undoAndExpect(ed.document, 'X\n2\n');
    await revertDoc(ed.document);
  });

  test('hunk commands are no-ops with a warning while running', async () => {
    await simulateClaude({ modify: 'a.txt', from: '1\n2\n', to: 'X\n2\n' });
    const [hunk] = await hunksOf('a.txt');
    await writeState(storage(), true);
    const s = await store();
    await waitFor(async () => (await s.refresh(), s.running));
    const orig = w.showWarningMessage;
    const warnings: string[] = [];
    w.showWarningMessage = async (m: string) => void warnings.push(m);
    try {
      await vscode.commands.executeCommand('claudeReview.rejectHunk', 'a.txt', hunk.id);
      await vscode.commands.executeCommand('claudeReview.acceptHunk', 'a.txt', hunk.id);
      await loadDoc('a.txt');
      const lenses = await vscode.commands.executeCommand<vscode.CodeLens[]>('vscode.executeCodeLensProvider', uri('a.txt'));
      assert.strictEqual(lenses.length, 0);
    } finally {
      w.showWarningMessage = orig;
      await writeState(storage(), false);
    }
    assert.strictEqual(warnings.length, 2);
    assert.strictEqual(read('a.txt'), 'X\n2\n');
    assert.strictEqual((await hunksOf('a.txt')).length, 1);
  });

  test('resolving the last hunk closes the review tab and opens the file normally', async () => {
    await simulateClaude({ modify: 'a.txt', from: '1\n2\n', to: 'X\n2\n' });
    await vscode.commands.executeCommand('claudeReview.openFile', 'a.txt');
    const isReviewTab = (t: vscode.Tab) => t.input instanceof vscode.TabInputTextDiff && t.input.original.scheme === 'claude-review';
    const reviewTabs = () => vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter(isReviewTab);
    await waitFor(() => reviewTabs().length === 1);
    await vscode.commands.executeCommand('claudeReview.acceptFile', 'a.txt');
    await waitFor(() => reviewTabs().length === 0);
    await waitFor(() => {
      const ed = vscode.window.activeTextEditor;
      return ed?.document.uri.fsPath === uri('a.txt').fsPath && vscode.window.tabGroups.activeTabGroup.activeTab?.input instanceof vscode.TabInputText;
    });
  });

  test('inline diff settings are applied while a review tab is open and restored after', async () => {
    const cfg = () => vscode.workspace.getConfiguration();
    const before = [cfg().inspect('diffEditor.renderSideBySide')?.globalValue, cfg().inspect('diffEditor.codeLens')?.globalValue];
    await simulateClaude({ modify: 'a.txt', from: '1\n2\n', to: 'X\n2\n' });
    await vscode.commands.executeCommand('claudeReview.openFile', 'a.txt');
    await waitFor(() => cfg().get('diffEditor.renderSideBySide') === false && cfg().get('diffEditor.codeLens') === true);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await waitFor(() => cfg().inspect('diffEditor.renderSideBySide')?.globalValue === before[0]);
    await waitFor(() => cfg().inspect('diffEditor.codeLens')?.globalValue === before[1]);
  });

  test('deleted file: diff against an empty doc with Restore / Delete lenses', async () => {
    await simulateClaude({ delete: 'a.txt', from: 'keep me\n' });
    await vscode.commands.executeCommand('claudeReview.openFile', 'a.txt');
    await waitFor(() => vscode.window.visibleTextEditors.some((e) => e.document.uri.fragment === 'empty'));
    const empty = vscode.window.visibleTextEditors.find((e) => e.document.uri.fragment === 'empty')!;
    const lenses = await vscode.commands.executeCommand<vscode.CodeLens[]>('vscode.executeCodeLensProvider', empty.document.uri);
    assert.deepStrictEqual(lenses.map((l) => l.command?.title), ['Restore (Reject)', 'Delete (Accept)']);
    await vscode.commands.executeCommand('claudeReview.rejectFile', empty.document.uri);
    assert.strictEqual(read('a.txt'), 'keep me\n');
  });

  suite('advance after resolve', () => {
    const folderKey = () => vscode.workspace.workspaceFolders![0].uri.toString();
    const activeLine = () => vscode.window.activeTextEditor?.selection.active.line;
    const activeFsPath = () => vscode.window.activeTextEditor?.document.uri.fsPath;
    const reviewTabs = () =>
      vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter((t) => t.input instanceof vscode.TabInputTextDiff && t.input.original.scheme === 'claude-review');
    const overviewActive = () => {
      const t = vscode.window.tabGroups.activeTabGroup.activeTab;
      return t?.input instanceof vscode.TabInputWebview && t.label === 'Claude Review';
    };

    /** Open the review of `rel`, focus its file editor and put the cursor on `line`. */
    async function reviewAt(rel: string, line: number): Promise<vscode.TextEditor> {
      await vscode.commands.executeCommand('claudeReview.openFile', rel);
      await waitFor(() => activeFsPath() === uri(rel).fsPath);
      const ed = vscode.window.activeTextEditor!;
      await focusDoc(ed.document);
      ed.selection = new vscode.Selection(line, 0, line, 0);
      return ed;
    }

    /** Resolve hunk `index` like a CodeLens click: explicit ids, from the focused review editor. */
    async function resolveHunk(verb: 'accept' | 'reject', rel: string, index: number): Promise<void> {
      const h = (await hunksOf(rel))[index];
      await vscode.commands.executeCommand(`claudeReview.${verb}Hunk`, rel, h.id, folderKey());
    }

    const THREE_FROM = '1\n2\n3\n4\n5\n6\n7\n';
    const THREE_TO = 'X\n2\n3\nY\nY2\n5\n6\nZ\n';

    test('accept the middle hunk of 3 -> cursor on the third hunk', async () => {
      await simulateClaude({ modify: 'a.txt', from: THREE_FROM, to: THREE_TO });
      await reviewAt('a.txt', 0);
      await resolveHunk('accept', 'a.txt', 1);
      await waitFor(() => activeLine() === 7);
      assert.strictEqual((await hunksOf('a.txt')).length, 2);
    });

    test('reject the middle hunk of 3 (line count changes) -> cursor on the third hunk, not skipped', async () => {
      await simulateClaude({ modify: 'a.txt', from: THREE_FROM, to: THREE_TO });
      await reviewAt('a.txt', 0);
      await resolveHunk('reject', 'a.txt', 1);
      assert.strictEqual(read('a.txt').replace(/\r\n/g, '\n'), 'X\n2\n3\n4\n5\n6\nZ\n');
      await waitFor(() => activeLine() === 6);
    });

    test('accept the last hunk of a.txt with b.txt pending -> b.txt review on its first hunk, same group', async () => {
      await simulateClaude({ modify: 'a.txt', from: '1\n2\n', to: 'X\n2\n' });
      await simulateClaude({ modify: 'b.txt', from: '1\n2\n', to: '1\nY\n' });
      await reviewAt('a.txt', 0);
      const groups = vscode.window.tabGroups.all.length;
      const column = vscode.window.tabGroups.activeTabGroup.viewColumn;
      await resolveHunk('accept', 'a.txt', 0);
      await waitFor(() => activeFsPath() === uri('b.txt').fsPath && activeLine() === 1);
      assert.strictEqual(vscode.window.tabGroups.all.length, groups);
      assert.strictEqual(vscode.window.tabGroups.activeTabGroup.viewColumn, column);
      await waitFor(() => reviewTabs().length === 1); // a's tab closed, b's open
    });

    test('accept the last hunk with hunks above and no other file -> wraps to the first remaining hunk', async () => {
      await simulateClaude({ modify: 'a.txt', from: '1\n2\n3\n4\n', to: 'X\n2\n3\nY\n' });
      await reviewAt('a.txt', 0);
      await resolveHunk('accept', 'a.txt', 1);
      await waitFor(() => activeLine() === 0);
    });

    test('accept the last change anywhere -> overview tab is active and says all reviewed', async () => {
      await simulateClaude({ modify: 'a.txt', from: '1\n2\n', to: 'X\n2\n' });
      await reviewAt('a.txt', 0);
      await resolveHunk('accept', 'a.txt', 0);
      await waitFor(overviewActive);
      const api = await testApi();
      await waitFor(() => !!api.overview.html()?.includes('All changes reviewed.'));
    });

    test('acceptFile from the overview tab -> next pending file opens', async () => {
      await simulateClaude({ modify: 'a.txt', from: '1\n2\n', to: 'X\n2\n' });
      await simulateClaude({ modify: 'b.txt', from: '1\n2\n', to: '1\nY\n' });
      await reviewAt('a.txt', 0);
      const api = await testApi();
      api.overview.post({ type: 'accept', folderKey: folderKey(), relPath: 'a.txt' });
      await waitFor(() => activeFsPath() === uri('b.txt').fsPath && activeLine() === 1);
    });
  });
});
