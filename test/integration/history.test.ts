import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { historyUri } from '../../src/ui/checkpointProvider';
import { MSG_LOCKED } from '../../src/ui/commands';
import { RESTORE_ALL, SKIP_EDITED, UNDO_RESTORE } from '../../src/ui/historyText';
import { absOf, Claude, DIR, folderOf, get, getAll, pendingOf, put, restore, restoresOf, showChanges, testApi, useHistory, waitFor } from './historyHelpers';

suite('history', function () {
  this.timeout(process.env.CI ? 300_000 : 180_000); // every hook call is a process of its own, and shell calls run git
  const dialogs = useHistory();
  const ws = () => folderOf(0);

  test('three prompts: restore to before the first, then undo the restore', async () => {
    const names = ['edited.txt', 'created.txt', 'by-shell.txt', 'deleted.txt', 'binary.bin'];
    put(ws(), 'edited.txt', 'v0\n');
    put(ws(), 'by-shell.txt', 's0\n');
    put(ws(), 'deleted.txt', 'keep me\n');
    put(ws(), 'binary.bin', Buffer.from([0, 1, 2, 255]));
    const original = getAll(ws(), names);

    const claude = new Claude(ws(), 'history-three');
    const first = await claude.prompt('first prompt');
    await claude.write('edited.txt', 'v1\n');
    await claude.write('created.txt', 'n1\n');
    await claude.stop(first);
    const second = await claude.prompt('second prompt');
    await claude.write('edited.txt', 'v2\n');
    await claude.write('created.txt', 'n2\n');
    await claude.shell(() => put(ws(), 'by-shell.txt', 'changed by a command\n'));
    await claude.stop(second);
    const third = await claude.prompt('third prompt');
    await claude.write('edited.txt', 'v3\n');
    await claude.write('binary.bin', Buffer.from([0, 9, 9]));
    await claude.shell(() => fs.rmSync(absOf(ws(), 'deleted.txt')));
    await claude.stop(third);
    const latest = getAll(ws(), names);
    const pending = await pendingOf(ws());
    assert.deepStrictEqual(pending, ['binary.bin', 'deleted.txt', 'edited.txt'], 'the third prompt is under review');

    dialogs.answer = () => RESTORE_ALL;
    await restore(ws(), first);
    assert.deepStrictEqual(dialogs.questions, [
      {
        message: 'Restore 5 files to before "first prompt"?',
        detail: `This undoes 3 prompts. 1 file that did not exist then is deleted: ${DIR}/created.txt. Your current files are saved first, and "Undo restore" brings them back.`,
        buttons: [RESTORE_ALL],
      },
    ]);
    assert.deepStrictEqual(getAll(ws(), names), original);
    assert.ok(dialogs.notes.includes('Restored 5 files.'), dialogs.notes.join(' | '));
    assert.deepStrictEqual(await pendingOf(ws()), [], 'what was undone is no longer under review');

    const [entry] = await restoresOf(ws());
    assert.ok(entry, 'the restore is in the history');
    await restore(ws(), entry);
    assert.strictEqual(dialogs.questions.length, 2);
    assert.strictEqual(dialogs.questions[1].message, 'Undo the restore to before "first prompt"? This changes 5 files.');
    assert.deepStrictEqual(getAll(ws(), names), latest);
    assert.deepStrictEqual(await pendingOf(ws()), pending, 'the third prompt is under review again');
    assert.deepStrictEqual(dialogs.errors, []);
  });

  test('Undo restore on the notification brings the files back without a second question', async () => {
    put(ws(), 'a.txt', 'before\n');
    const claude = new Claude(ws(), 'history-note');
    const turn = await claude.prompt('change a file');
    await claude.write('a.txt', 'after\n');
    await claude.write('b.txt', 'new\n');
    await claude.stop(turn);

    const seen: (string | null)[] = [];
    const sub = (await testApi()).history.onDidChange(() => seen.push(get(ws(), 'a.txt')));
    try {
      dialogs.answer = () => RESTORE_ALL;
      dialogs.press = UNDO_RESTORE;
      await restore(ws(), turn);
      await waitFor('the restore is undone', () => dialogs.notes.filter((n) => n === 'Restored 2 files.').length === 2);
    } finally {
      sub.dispose();
    }
    assert.ok(seen.includes('before\n'), 'the restore itself was done first');
    assert.deepStrictEqual(getAll(ws(), ['a.txt', 'b.txt']), { 'a.txt': 'after\n', 'b.txt': 'new\n' });
    assert.strictEqual(dialogs.questions.length, 1, 'only the restore asked');
    assert.deepStrictEqual(dialogs.errors, []);
  });

  test('a file and a folder that a shell command deleted come back', async () => {
    const names = ['alone.txt', 'folder/one.txt', 'folder/deep/two.txt'];
    for (const n of names) put(ws(), n, `text of ${n}\n`);
    const original = getAll(ws(), names);
    const claude = new Claude(ws(), 'history-shell');
    const turn = await claude.prompt('clean up');
    await claude.shell(() => {
      fs.rmSync(absOf(ws(), 'alone.txt'));
      fs.rmSync(absOf(ws(), 'folder'), { recursive: true });
    });
    await claude.stop(turn);
    const gone = { 'alone.txt': null, 'folder/one.txt': null, 'folder/deep/two.txt': null };
    assert.deepStrictEqual(getAll(ws(), names), gone);

    dialogs.answer = () => RESTORE_ALL;
    await restore(ws(), turn);
    assert.deepStrictEqual(getAll(ws(), names), original);

    await restore(ws(), (await restoresOf(ws()))[0]);
    assert.deepStrictEqual(getAll(ws(), names), gone, 'undoing the restore deletes them again');
    assert.deepStrictEqual(dialogs.errors, []);
  });

  test('a file with unsaved text in the editor is left alone; once it is saved, it can be restored', async () => {
    for (const n of ['open.txt', 'other.txt']) put(ws(), n, 'one\n');
    const claude = new Claude(ws(), 'history-unsaved');
    const turn = await claude.prompt('change two files');
    for (const n of ['open.txt', 'other.txt']) await claude.write(n, 'two\n');
    await claude.stop(turn);

    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(absOf(ws(), 'open.txt')));
    await vscode.window.showTextDocument(doc, { preview: false });
    assert.strictEqual(doc.getText(), 'two\n');
    const edit = new vscode.WorkspaceEdit();
    edit.insert(doc.uri, doc.positionAt(doc.getText().length), 'typed by the user\n');
    assert.ok(await vscode.workspace.applyEdit(edit));
    const typed = 'two\ntyped by the user\n';
    assert.ok(doc.isDirty);
    assert.strictEqual(get(ws(), 'open.txt'), 'two\n', 'the text is only in the editor');

    dialogs.answer = () => RESTORE_ALL;
    await restore(ws(), turn);
    const { detail } = dialogs.questions[0];
    assert.ok(detail.includes(`${DIR}/open.txt`) && detail.includes('unsaved changes'), detail);
    assert.strictEqual(get(ws(), 'other.txt'), 'one\n');
    assert.strictEqual(get(ws(), 'open.txt'), 'two\n', 'the file on disk is left alone');
    assert.ok(doc.isDirty);
    assert.strictEqual(doc.getText(), typed, 'the text in the editor is left alone');

    assert.ok(await doc.save());
    await restore(ws(), turn);
    assert.strictEqual(get(ws(), 'open.txt'), 'one\n');
    await waitFor('the editor shows the restored text', () => doc.getText() === 'one\n' && !doc.isDirty);

    await restore(ws(), (await restoresOf(ws()))[0]);
    assert.strictEqual(get(ws(), 'open.txt'), typed);
    await waitFor('the editor shows the text of the user', () => doc.getText() === typed);
    assert.deepStrictEqual(dialogs.errors, []);
  });

  test('Keep All before the restore: the restore still works', async () => {
    const names = ['kept.txt', 'kept-shell.txt'];
    for (const n of names) put(ws(), n, 'original\n');
    const original = getAll(ws(), names);
    const claude = new Claude(ws(), 'history-keep');
    const turn = await claude.prompt('change two files');
    await claude.write('kept.txt', 'changed\n');
    await claude.shell(() => put(ws(), 'kept-shell.txt', 'changed by a command\n'));
    await claude.stop(turn);
    const latest = getAll(ws(), names);
    assert.strictEqual((await pendingOf(ws())).length, 2);

    await vscode.commands.executeCommand('claudeReview.keepAll');
    assert.deepStrictEqual(await pendingOf(ws()), []);
    assert.deepStrictEqual(getAll(ws(), names), latest, 'Keep All changes no file');

    dialogs.answer = () => RESTORE_ALL;
    await restore(ws(), turn);
    assert.deepStrictEqual(getAll(ws(), names), original);

    await restore(ws(), (await restoresOf(ws()))[0]);
    assert.deepStrictEqual(getAll(ws(), names), latest);
    assert.deepStrictEqual(await pendingOf(ws()), [], 'what was kept stays kept');
    assert.deepStrictEqual(dialogs.errors, []);
  });

  test('while Claude runs the restore is refused and no file changes', async () => {
    put(ws(), 'a.txt', 'before\n');
    const claude = new Claude(ws(), 'history-running');
    const first = await claude.prompt('first prompt');
    await claude.write('a.txt', 'after\n');
    await claude.stop(first);
    await claude.prompt('second prompt');
    const store = (await testApi()).stores.get(ws().uri.toString());
    await waitFor('the extension sees that Claude runs', () => store.running);

    dialogs.answer = () => RESTORE_ALL;
    await restore(ws(), first);
    assert.deepStrictEqual(dialogs.questions, [], 'nothing is asked');
    assert.ok(dialogs.notes.includes(MSG_LOCKED), dialogs.notes.join(' | '));
    assert.strictEqual(get(ws(), 'a.txt'), 'after\n');
    assert.deepStrictEqual(await restoresOf(ws()), []);
  });

  test('a prompt that starts while the question is open stops the restore', async () => {
    put(ws(), 'a.txt', 'before\n');
    const claude = new Claude(ws(), 'history-race');
    const first = await claude.prompt('first prompt');
    await claude.write('a.txt', 'after\n');
    await claude.stop(first);

    dialogs.answer = async () => {
      await claude.prompt('second prompt');
      return RESTORE_ALL;
    };
    await restore(ws(), first);
    assert.strictEqual(dialogs.questions.length, 1);
    assert.ok(dialogs.notes.some((n) => n.startsWith('No file was restored.') && n.includes(MSG_LOCKED)), dialogs.notes.join(' | '));
    assert.strictEqual(get(ws(), 'a.txt'), 'after\n');
    assert.deepStrictEqual(await restoresOf(ws()), []);
  });

  test('Restore, skip edited files leaves the edited file alone; Cancel changes nothing', async () => {
    const names = ['claude.txt', 'mine.txt'];
    for (const n of names) put(ws(), n, 'original\n');
    const claude = new Claude(ws(), 'history-skip');
    const turn = await claude.prompt('change two files');
    for (const n of names) await claude.write(n, 'by claude\n');
    await claude.stop(turn);
    put(ws(), 'mine.txt', 'by claude\nand by me\n');
    const edited = getAll(ws(), names);

    await restore(ws(), turn); // Cancel
    assert.deepStrictEqual(dialogs.questions[0].buttons, [RESTORE_ALL, SKIP_EDITED]);
    assert.ok(dialogs.questions[0].detail.includes(`1 file may have other edits since then: ${DIR}/mine.txt.`), dialogs.questions[0].detail);
    assert.deepStrictEqual(getAll(ws(), names), edited);
    assert.deepStrictEqual(await restoresOf(ws()), []);

    dialogs.answer = (q) => (q.buttons.includes(SKIP_EDITED) ? SKIP_EDITED : RESTORE_ALL);
    await restore(ws(), turn);
    assert.deepStrictEqual(getAll(ws(), names), { ...edited, 'claude.txt': 'original\n' });
    assert.ok(dialogs.notes.includes(`Restored 1 file. Not restored: ${DIR}/mine.txt (it has other edits).`), dialogs.notes.join(' | '));
    assert.deepStrictEqual(await pendingOf(ws()), ['mine.txt'], 'the skipped file stays under review');

    await restore(ws(), (await restoresOf(ws()))[0]);
    assert.deepStrictEqual(getAll(ws(), names), edited);
    assert.deepStrictEqual(dialogs.errors, []);
  });

  test('Show changes opens the changes of one prompt', async () => {
    put(ws(), 'changed.txt', 'v0\n');
    put(ws(), 'deleted.txt', 'was here\n');
    const claude = new Claude(ws(), 'history-show');
    const first = await claude.prompt('change three files');
    await claude.write('changed.txt', 'v1\n');
    await claude.write('created.txt', 'new\n');
    await claude.shell(() => fs.rmSync(absOf(ws(), 'deleted.txt')));
    await claude.stop(first);
    const second = await claude.prompt('change one again');
    await claude.write('changed.txt', 'v2\n');
    await claude.stop(second);

    await showChanges(ws(), first);
    assert.deepStrictEqual(dialogs.errors, []);
    assert.ok(!dialogs.notes.some((n) => n.startsWith('Not shown') || n.startsWith('There are no changes')), dialogs.notes.join(' | '));
    const labels = () => vscode.window.tabGroups.all.flatMap((g) => g.tabs).map((t) => t.label);
    await waitFor('the tab with the changes is open', () => labels().some((l) => l.includes('Changes of "change three files"')));

    // The page shows these documents: the file before and after the first prompt, not as it is now.
    const text = async (side: 'before' | 'after') => (await vscode.workspace.openTextDocument(historyUri(ws(), first, path.posix.join(DIR, 'changed.txt'), side))).getText();
    assert.deepStrictEqual([await text('before'), await text('after')], ['v0\n', 'v1\n']);
  });
});
