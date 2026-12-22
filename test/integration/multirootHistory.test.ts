import * as assert from 'assert';
import { RESTORE_ALL } from '../../src/ui/historyText';
import { Claude, folderOf, getAll, pendingOf, put, restore, restoresOf, useHistory } from './historyHelpers';

suite('history in two folders', function () {
  this.timeout(process.env.CI ? 300_000 : 180_000); // every hook call is a process of its own, and shell calls run git
  const dialogs = useHistory();

  test('one prompt changed both folders: both are restored, and one undo brings both back', async () => {
    const [alpha, beta] = [folderOf(0), folderOf(1)];
    const names = ['edited.txt', 'by-shell.txt'];
    const state = () => ({ alpha: getAll(alpha, names), beta: getAll(beta, names) });
    for (const f of [alpha, beta]) for (const n of names) put(f, n, `original in ${f.name}\n`);
    const original = state();

    const claude = new Claude(alpha, 'history-two-folders');
    const turn = await claude.prompt('change both folders');
    await claude.write('edited.txt', 'edited in alpha\n');
    await claude.write('edited.txt', 'edited in beta\n', beta);
    await claude.shell(() => put(beta, 'by-shell.txt', 'changed by a command\n'));
    await claude.stop(turn, [alpha, beta]);
    const latest = state();
    assert.deepStrictEqual([await pendingOf(alpha), await pendingOf(beta)], [['edited.txt'], ['by-shell.txt', 'edited.txt']]);

    dialogs.answer = () => RESTORE_ALL;
    await restore(alpha, turn);
    assert.deepStrictEqual(dialogs.questions, [
      {
        message: 'Restore 3 files to before "change both folders"?',
        detail: `This undoes 1 prompt. This covers the folders ${alpha.name} and ${beta.name}. Your current files are saved first, and "Undo restore" brings them back.`,
        buttons: [RESTORE_ALL],
      },
    ]);
    assert.deepStrictEqual(state(), original);
    assert.deepStrictEqual([await pendingOf(alpha), await pendingOf(beta)], [[], []]);

    const [inAlpha, inBeta] = [await restoresOf(alpha), await restoresOf(beta)];
    assert.strictEqual(inAlpha.length, 1);
    assert.deepStrictEqual(inBeta, inAlpha, 'one restore has one id in both folders');
    await restore(beta, inBeta[0]); // the row of either folder undoes it in both
    assert.strictEqual(dialogs.questions.length, 2);
    assert.strictEqual(dialogs.questions[1].message, 'Undo the restore to before "change both folders"? This changes 3 files.');
    assert.deepStrictEqual(state(), latest);
    assert.deepStrictEqual([await pendingOf(alpha), await pendingOf(beta)], [['edited.txt'], ['by-shell.txt', 'edited.txt']]);
    assert.deepStrictEqual(dialogs.errors, []);
  });
});
