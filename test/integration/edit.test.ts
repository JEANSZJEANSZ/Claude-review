import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import type { Editor } from '../../src/edit/command';
import { captureBaseline } from '../../src/hook/capture';
import { runHook } from '../../src/hook/hook';
import { writeState } from '../../src/hook/state';
import { baselinePath, storageDirFor } from '../../src/shared/paths';
import { retryTransient } from '../../src/shared/retry';
import { requireFocus } from './focus';

const COMMAND = 'claudeReview.inlineEdit';
const LOCKED = 'Claude is still working — wait until it finishes.';

async function testApi(): Promise<any> {
  const ext = vscode.extensions.getExtension('JEANSZJEANSZ.claude-reviewer')!;
  return (await ext.activate())._test;
}

const wsDir = () => vscode.workspace.workspaceFolders![0].uri.fsPath;
const storage = () => storageDirFor(wsDir(), process.env);
const abs = (rel: string) => path.join(wsDir(), rel);
const bytes = (rel: string) => fs.readFileSync(abs(rel));
const text = (rel: string) => fs.readFileSync(abs(rel), 'utf8');
const hasCopy = (rel: string) => fs.existsSync(baselinePath(storage(), rel));
const copy = (rel: string) => JSON.parse(fs.readFileSync(baselinePath(storage(), rel), 'utf8'));

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 10000): Promise<void> {
  const end = Date.now() + timeoutMs * (process.env.CI ? 3 : 1);
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > end) throw new Error('waitFor: timed out');
    await new Promise((r) => setTimeout(r, 50));
  }
}

suite('inline edit', () => {
  const w = vscode.window as any;
  const real = { info: w.showInformationMessage, warn: w.showWarningMessage, error: w.showErrorMessage };
  let shown: string[];
  let buttons: string[];
  /** What a toast with buttons answers. */
  let pick: string | undefined;
  let asked: number;

  async function store(): Promise<any> {
    return [...(await testApi()).stores.values()][0];
  }

  /** Open `rel` and select the given lines (0-based, whole lines without the last line break). */
  async function select(rel: string, from: number, to = from): Promise<vscode.TextEditor> {
    const editor = await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(abs(rel)), { preview: false });
    editor.selection = new vscode.Selection(from, 0, to, editor.document.lineAt(to).text.length);
    return editor;
  }

  async function setEditor(editor: Editor, instruction = 'change it'): Promise<void> {
    (await testApi()).inlineEdit.setEditor((...args: Parameters<Editor>) => {
      asked++;
      return editor(...args);
    }, instruction);
  }

  const answer = (replacement: string): Editor => async () => ({ replacement, explanation: 'done' });

  /** An answer that the test sends when it is ready. */
  function held(): { editor: Editor; send(replacement: string): void } {
    let resolve: (r: { replacement: string; explanation: string }) => void;
    const promise = new Promise<{ replacement: string; explanation: string }>((r) => (resolve = r));
    return { editor: () => promise, send: (replacement) => resolve({ replacement, explanation: 'done' }) };
  }

  setup(async () => {
    shown = [];
    buttons = [];
    pick = undefined;
    asked = 0;
    const record = async (m: string, ...items: string[]) => {
      shown.push(m);
      buttons.push(...items);
      return pick;
    };
    w.showInformationMessage = record;
    w.showWarningMessage = record;
    w.showErrorMessage = record;
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await retryTransient(async () => fs.rmSync(path.join(storage(), 'baselines'), { recursive: true, force: true }));
    await writeState(storage(), false);
    await (await store()).refresh();
    await waitFor(async () => !(await store()).running);
  });

  teardown(async () => {
    w.showInformationMessage = real.info;
    w.showWarningMessage = real.warn;
    w.showErrorMessage = real.error;
    const { inlineEdit } = await testApi();
    inlineEdit.setEditor();
    // A question or an answer that a failed test left open would block the edits of all later tests.
    inlineEdit.cancel();
    await vscode.commands.executeCommand('claudeReview.inlineEditClose');
    await vscode.commands.executeCommand('workbench.action.closeQuickOpen');
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await writeState(storage(), false);
    for (const name of fs.readdirSync(wsDir())) {
      if (!name.startsWith('edit-')) continue;
      fs.chmodSync(abs(name), 0o666);
      fs.rmSync(abs(name), { force: true });
    }
    await retryTransient(async () => fs.rmSync(path.join(storage(), 'baselines'), { recursive: true, force: true }));
  });

  test('edit then Undo gives the same bytes back (CRLF, BOM, no final newline)', async () => {
    const before = Buffer.from('\uFEFFone\r\ntwo\r\nthree', 'utf8');
    fs.writeFileSync(abs('edit-crlf.txt'), before);
    await select('edit-crlf.txt', 1);
    await setEditor(answer('TWO\nand a half'));
    await vscode.commands.executeCommand(COMMAND);
    assert.strictEqual(text('edit-crlf.txt'), '\uFEFFone\r\nTWO\r\nand a half\r\nthree');
    assert.strictEqual(copy('edit-crlf.txt').sessionId, 'inline-edit');
    const s = await store();
    await s.refresh();
    assert.ok(s.files.some((f: any) => f.relPath === 'edit-crlf.txt'), 'the change is pending');
    await s.rejectFile('edit-crlf.txt');
    assert.ok(bytes('edit-crlf.txt').equals(before), JSON.stringify(text('edit-crlf.txt')));
  });

  test('unsaved edits are saved first, so Undo keeps them', async () => {
    fs.writeFileSync(abs('edit-dirty.txt'), 'one\ntwo\n');
    const editor = await select('edit-dirty.txt', 0);
    await editor.edit((b) => b.insert(new vscode.Position(1, 0), 'mine\n'));
    editor.selection = new vscode.Selection(0, 0, 0, 3);
    await setEditor(answer('ONE'));
    await vscode.commands.executeCommand(COMMAND);
    assert.strictEqual(text('edit-dirty.txt'), 'ONE\nmine\ntwo\n');
    await (await store()).rejectFile('edit-dirty.txt');
    assert.strictEqual(text('edit-dirty.txt'), 'one\nmine\ntwo\n');
  });

  test('a selection of whole lines keeps its last line break', async () => {
    fs.writeFileSync(abs('edit-lines.txt'), 'one\ntwo\nthree\n');
    const editor = await select('edit-lines.txt', 1);
    editor.selection = new vscode.Selection(1, 0, 2, 0);
    await setEditor(answer('TWO'));
    await vscode.commands.executeCommand(COMMAND);
    assert.strictEqual(text('edit-lines.txt'), 'one\nTWO\nthree\n');
  });

  test('cancel changes nothing and frees the next edit', async () => {
    fs.writeFileSync(abs('edit-cancel.txt'), 'one\n');
    await select('edit-cancel.txt', 0);
    await setEditor((_req, opts) => new Promise((resolve) => opts.signal.addEventListener('abort', () => resolve({ error: 'Cancelled.' }))));
    const run = vscode.commands.executeCommand(COMMAND);
    await waitFor(() => asked === 1);
    await vscode.commands.executeCommand(COMMAND); // a second one while the first waits
    assert.strictEqual(asked, 1);
    assert.deepStrictEqual(shown, ['Claude is already editing. Wait for it, or press Cancel.']);
    const t = await testApi();
    assert.strictEqual(t.inlineEdit.cancel(), true);
    await run;
    assert.strictEqual(text('edit-cancel.txt'), 'one\n');
    assert.strictEqual(hasCopy('edit-cancel.txt'), false);
    assert.strictEqual(t.inlineEdit.cancel(), false);
    await setEditor(answer('two'));
    await vscode.commands.executeCommand(COMMAND);
    assert.strictEqual(text('edit-cancel.txt'), 'two\n');
  });

  test('the question box: an answer goes to Claude, closing it does nothing, a new question replaces an open one', async function () {
    await requireFocus(this); // the box counts as open once the cursor is in it
    fs.writeFileSync(abs('edit-box.txt'), 'zero\none\n');
    await select('edit-box.txt', 1);
    const seen: string[] = [];
    (await testApi()).inlineEdit.setEditor(async (req: { instruction: string }) => {
      seen.push(req.instruction);
      return { replacement: 'ONE', explanation: 'done' };
    });
    // Sending does nothing until the box is open, so these repeat until the edit has ended.
    const until = async (run: Thenable<unknown>, command: string, ...args: unknown[]) => {
      let ended = false;
      void run.then(() => (ended = true));
      await waitFor(async () => {
        if (!ended) await vscode.commands.executeCommand(command, ...args);
        return ended;
      });
    };
    await until(vscode.commands.executeCommand(COMMAND), 'claudeReview.inlineEditClose');
    assert.deepStrictEqual([seen, text('edit-box.txt')], [[], 'zero\none\n']);

    let firstEnded = false;
    void vscode.commands.executeCommand(COMMAND).then(() => (firstEnded = true));
    // VS Code reports the text field of the box as the active editor.
    await waitFor(() => firstEnded || vscode.window.activeTextEditor?.document.uri.scheme === 'comment');
    assert.strictEqual(firstEnded, false, `the first question is open: ${shown.join()}`);
    await until(vscode.commands.executeCommand(COMMAND), 'claudeReview.inlineEditSend', { text: 'make it loud' });
    assert.strictEqual(firstEnded, true, shown.join());
    assert.deepStrictEqual([seen, text('edit-box.txt'), shown], [['make it loud'], 'zero\nONE\n', []]);
  });

  test('the question box opens again right after it was closed, also when it was still opening', async () => {
    fs.writeFileSync(abs('edit-again.txt'), 'zero\none\n');
    await select('edit-again.txt', 1);
    (await testApi()).inlineEdit.setEditor(answer('ONE'));
    // Closed while it opens, just after, and with the cursor in it; the next one starts at once.
    for (const open of [0, 60, 150, 300, 500, 500]) {
      let ended = false;
      const run = vscode.commands.executeCommand(COMMAND).then(() => (ended = true));
      await new Promise((r) => setTimeout(r, open));
      assert.strictEqual(ended, false, `the question is open after ${open} ms: ${shown.join()}`);
      await waitFor(async () => {
        if (!ended) await vscode.commands.executeCommand('claudeReview.inlineEditClose');
        return ended;
      }, 1500);
      await run;
    }
    assert.deepStrictEqual(shown, []);
    assert.strictEqual(vscode.window.activeTextEditor?.document.uri.fsPath.toLowerCase(), abs('edit-again.txt').toLowerCase());
    assert.strictEqual(text('edit-again.txt'), 'zero\none\n');
  });

  test('the model chosen in the question box is used at once, is remembered, and leaves the box open', async function () {
    await requireFocus(this); // the box counts as open once the cursor is in it
    fs.writeFileSync(abs('edit-model.txt'), 'zero\none\n');
    await select('edit-model.txt', 1);
    const models: string[] = [];
    (await testApi()).inlineEdit.setEditor(async (_req: unknown, opts: { model: string }) => {
      models.push(opts.model);
      return { replacement: 'ONE', explanation: 'done' };
    });
    const setting = () => vscode.workspace.getConfiguration('claudeReview.inlineEdit');
    const quickPick = w.showQuickPick;
    let offered: { id: string; description: string }[] = [];
    try {
      let ended = false;
      const run = vscode.commands.executeCommand(COMMAND).then(() => (ended = true));
      const inBox = () => vscode.window.activeTextEditor?.document.uri.scheme === 'comment';
      await waitFor(inBox);
      w.showQuickPick = async () => undefined; // closed without a choice
      await vscode.commands.executeCommand('claudeReview.inlineEditModel');
      assert.strictEqual(setting().get('model'), 'sonnet');
      w.showQuickPick = async (items: typeof offered) => (offered = items).find((i) => i.id === 'opus');
      await vscode.commands.executeCommand('claudeReview.inlineEditModel');
      assert.deepStrictEqual(offered.map((i) => [i.id, i.description.includes('selected')]), [['haiku', false], ['sonnet', true], ['opus', false]]);
      assert.strictEqual(setting().inspect('model')?.globalValue, 'opus');
      assert.strictEqual(ended, false, `the question is still open: ${shown.join()}`);
      await waitFor(inBox);
      await vscode.commands.executeCommand('claudeReview.inlineEditSend', { text: 'make it loud' });
      await run;
      assert.deepStrictEqual([models, text('edit-model.txt'), shown], [['opus'], 'zero\nONE\n', []]);
    } finally {
      w.showQuickPick = quickPick;
      await setting().update('model', undefined, vscode.ConfigurationTarget.Global);
    }
  });

  test('an empty instruction does nothing', async () => {
    fs.writeFileSync(abs('edit-empty.txt'), 'one\n');
    await select('edit-empty.txt', 0);
    await setEditor(answer('two'), '  ');
    await vscode.commands.executeCommand(COMMAND);
    assert.strictEqual(asked, 0);
    assert.strictEqual(text('edit-empty.txt'), 'one\n');
  });

  test('typing while Claude answers: nothing is applied and the answer can be copied', async () => {
    fs.writeFileSync(abs('edit-typing.txt'), 'one\n');
    const editor = await select('edit-typing.txt', 0);
    const h = held();
    await setEditor(h.editor);
    pick = 'Copy Answer';
    await vscode.env.clipboard.writeText('');
    const run = vscode.commands.executeCommand(COMMAND);
    await waitFor(() => asked === 1);
    await editor.edit((b) => b.insert(new vscode.Position(1, 0), 'typed\n'));
    h.send('ANSWER');
    await run;
    assert.strictEqual(editor.document.getText(), 'one\ntyped\n');
    assert.strictEqual(text('edit-typing.txt'), 'one\n');
    assert.strictEqual(hasCopy('edit-typing.txt'), false);
    assert.deepStrictEqual(shown, ['The file changed while Claude was working, so nothing was applied.']);
    assert.deepStrictEqual(buttons, ['Copy Answer']);
    // Newer macOS versions ask the user before a program may read the clipboard, and nobody answers on a CI machine.
    if (process.platform !== 'darwin' || !process.env.CI) await waitFor(async () => (await vscode.env.clipboard.readText()) === 'ANSWER');
  });

  test('a file changed on disk while Claude answers is not overwritten', async () => {
    fs.writeFileSync(abs('edit-disk.txt'), 'one\n');
    await select('edit-disk.txt', 0);
    const h = held();
    await setEditor(h.editor);
    const run = vscode.commands.executeCommand(COMMAND);
    await waitFor(() => asked === 1);
    fs.writeFileSync(abs('edit-disk.txt'), 'someone else\n');
    h.send('ANSWER');
    await run;
    assert.strictEqual(text('edit-disk.txt'), 'someone else\n');
    assert.strictEqual(hasCopy('edit-disk.txt'), false);
  });

  test('Claude started meanwhile: nothing is applied', async () => {
    fs.writeFileSync(abs('edit-started.txt'), 'one\n');
    await select('edit-started.txt', 0);
    const h = held();
    await setEditor(h.editor);
    const run = vscode.commands.executeCommand(COMMAND);
    await waitFor(() => asked === 1);
    await writeState(storage(), true);
    h.send('ANSWER');
    await run;
    assert.strictEqual(text('edit-started.txt'), 'one\n');
    assert.strictEqual(hasCopy('edit-started.txt'), false);
    assert.deepStrictEqual(shown, [`${LOCKED} Nothing was applied.`]);
    assert.deepStrictEqual(buttons, ['Copy Answer']);
  });

  test('refused while Claude is working: nothing is sent', async () => {
    fs.writeFileSync(abs('edit-running.txt'), 'one\n');
    await select('edit-running.txt', 0);
    await setEditor(answer('two'));
    await writeState(storage(), true);
    await vscode.commands.executeCommand(COMMAND);
    assert.strictEqual(asked, 0);
    assert.deepStrictEqual(shown, [LOCKED]);
    assert.strictEqual(text('edit-running.txt'), 'one\n');
  });

  test('a file outside the folder is refused: nothing is sent', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-review-edit-'));
    try {
      const file = path.join(dir, 'other.txt');
      fs.writeFileSync(file, 'one\n');
      await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(file));
      await setEditor(answer('two'));
      await vscode.commands.executeCommand(COMMAND);
      assert.strictEqual(asked, 0);
      assert.strictEqual(fs.readFileSync(file, 'utf8'), 'one\n');
      assert.strictEqual(shown.length, 1);
    } finally {
      await vscode.commands.executeCommand('workbench.action.closeAllEditors');
      // On Windows the folder can stay held for a moment after its file was closed.
      await waitFor(() => {
        try {
          fs.rmSync(dir, { recursive: true, force: true });
          return true;
        } catch {
          return false;
        }
      });
    }
  });

  test('a file with older pending changes: Undo goes back to before all of them, and the next prompt keeps none', async () => {
    fs.writeFileSync(abs('edit-older.txt'), 'one\ntwo\n');
    await captureBaseline(wsDir(), 'edit-older.txt', process.env, 'older-session');
    fs.writeFileSync(abs('edit-older.txt'), 'ONE\ntwo\n');
    await select('edit-older.txt', 1);
    await setEditor(answer('TWO'));
    await vscode.commands.executeCommand(COMMAND);
    assert.strictEqual(text('edit-older.txt'), 'ONE\nTWO\n');
    const env = { ...process.env, CLAUDE_PROJECT_DIR: wsDir() };
    await runHook(['--claude-review', 'UserPromptSubmit'], JSON.stringify({ session_id: 'older-session' }), env);
    await runHook(['--claude-review', 'Stop'], JSON.stringify({ session_id: 'older-session' }), env);
    assert.ok(hasCopy('edit-older.txt'), 'still pending');
    const s = await store();
    await s.refresh();
    await s.rejectFile('edit-older.txt');
    assert.strictEqual(text('edit-older.txt'), 'one\ntwo\n');
  });

  test('a save that changes the selected code stops the edit', async () => {
    fs.writeFileSync(abs('edit-format.txt'), 'one\ntwo\n');
    const editor = await select('edit-format.txt', 1);
    await editor.edit((b) => b.insert(new vscode.Position(2, 0), 'x\n'));
    editor.selection = new vscode.Selection(1, 0, 1, 3);
    const format = vscode.workspace.onWillSaveTextDocument((e) =>
      e.waitUntil(Promise.resolve([vscode.TextEdit.insert(new vscode.Position(0, 0), 'header\n')])),
    );
    try {
      await setEditor(answer('TWO'));
      await vscode.commands.executeCommand(COMMAND);
    } finally {
      format.dispose();
    }
    assert.strictEqual(asked, 0);
    assert.strictEqual(text('edit-format.txt'), 'header\none\ntwo\nx\n');
    assert.strictEqual(shown.length, 1);
  });

  test('a save that fails takes the change back and leaves no copy', async () => {
    fs.writeFileSync(abs('edit-readonly.txt'), 'one\n');
    const editor = await select('edit-readonly.txt', 0);
    await setEditor(answer('two'));
    fs.chmodSync(abs('edit-readonly.txt'), 0o444);
    await vscode.commands.executeCommand(COMMAND);
    assert.strictEqual(text('edit-readonly.txt'), 'one\n');
    assert.strictEqual(editor.document.getText(), 'one\n');
    assert.strictEqual(hasCopy('edit-readonly.txt'), false);
    await vscode.commands.executeCommand('workbench.action.files.revert');
  });

  test('an edit that the editor refuses leaves no new copy, but keeps an older one', async () => {
    const ws = vscode.workspace as any;
    const realApply = ws.applyEdit;
    fs.writeFileSync(abs('edit-refused.txt'), 'one\n');
    fs.writeFileSync(abs('edit-refused-older.txt'), 'one\n');
    await captureBaseline(wsDir(), 'edit-refused-older.txt', process.env, 'older-session');
    fs.writeFileSync(abs('edit-refused-older.txt'), 'ONE\n');
    await setEditor(answer('two'));
    ws.applyEdit = async () => false;
    try {
      for (const rel of ['edit-refused.txt', 'edit-refused-older.txt']) {
        await select(rel, 0);
        await vscode.commands.executeCommand(COMMAND);
      }
    } finally {
      ws.applyEdit = realApply;
    }
    const changed = 'The file changed while Claude was working, so nothing was applied.';
    assert.deepStrictEqual(shown, [changed, changed]);
    assert.strictEqual(text('edit-refused.txt'), 'one\n');
    assert.strictEqual(hasCopy('edit-refused.txt'), false);
    assert.strictEqual(text('edit-refused-older.txt'), 'ONE\n');
    assert.strictEqual(copy('edit-refused-older.txt').content, 'one\n');
  });

  test('Claude started while the question was open: nothing is sent', async () => {
    fs.writeFileSync(abs('edit-asked.txt'), 'one\n');
    await select('edit-asked.txt', 0);
    await setEditor(answer('two'));
    const s = await store();
    const refresh = s.refresh;
    // The last thing before the question is the refresh of the review.
    s.refresh = async (...a: unknown[]) => {
      await refresh.apply(s, a);
      delete s.refresh;
      fs.writeFileSync(path.join(storage(), 'state.json'), JSON.stringify({ running: true, updatedAt: new Date().toISOString() }));
    };
    await vscode.commands.executeCommand(COMMAND);
    assert.strictEqual(asked, 0);
    assert.deepStrictEqual(shown, [LOCKED]);
  });

  test('a character that an older encoding may not have is not applied', async () => {
    const files = vscode.workspace.getConfiguration('files');
    await files.update('encoding', 'windows1252', vscode.ConfigurationTarget.Global);
    try {
      const before = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]); // "café" in Windows-1252
      fs.writeFileSync(abs('edit-legacy.txt'), before);
      const editor = await select('edit-legacy.txt', 0);
      assert.strictEqual(editor.document.getText(), 'café\n');
      await setEditor(answer('café →'));
      await vscode.commands.executeCommand(COMMAND);
      assert.ok(bytes('edit-legacy.txt').equals(before));
      assert.strictEqual(hasCopy('edit-legacy.txt'), false);
      assert.deepStrictEqual(buttons, ['Copy Answer']);
      await setEditor(answer('café noir'));
      await vscode.commands.executeCommand(COMMAND);
      assert.strictEqual(bytes('edit-legacy.txt').toString('latin1'), 'café noir\n');
    } finally {
      await files.update('encoding', undefined, vscode.ConfigurationTarget.Global);
    }
  });

  test('next and previous changed file, also from a deleted file and around the end', async () => {
    const names = ['edit-nav-a.txt', 'edit-nav-b.txt', 'edit-nav-c.txt'];
    for (const n of names) {
      fs.writeFileSync(abs(n), 'one\n');
      await captureBaseline(wsDir(), n, process.env, 'nav-session');
      fs.writeFileSync(abs(n), 'two\n');
    }
    fs.rmSync(abs(names[1]));
    const s = await store();
    await s.refresh();
    const order: string[] = s.files.map((f: any) => f.relPath).filter((r: string) => names.includes(r));
    assert.deepStrictEqual([...order].sort(), names);
    assert.strictEqual(s.files.length, 3);
    const at = () => names.find((n) => vscode.window.tabGroups.activeTabGroup.activeTab?.label.includes(n));
    const go = async (command: string, want: string) => {
      await vscode.commands.executeCommand(`claudeReview.${command}`);
      await waitFor(() => at() === want).catch(() => assert.strictEqual(at(), want, command));
    };
    for (const n of [order[0], order[1], order[2], order[0]]) await go('nextFile', n);
    for (const n of [order[2], order[1], order[0]]) await go('prevFile', n);
  });
});
