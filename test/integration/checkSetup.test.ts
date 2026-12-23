import * as assert from 'assert';
import * as vscode from 'vscode';
import type { Section } from '../../src/install/checkSetup';

suite('check setup', () => {
  test('tests this machine with the real hook, and lists the open folder', async function () {
    this.timeout(120000); // it starts Node.js six times
    const sections = await vscode.commands.executeCommand<Section[]>('claudeReview.checkSetup');
    assert.strictEqual(sections.length, 2);
    assert.deepStrictEqual(sections[0].checks.filter((c) => c.status !== 'ok'), []);
    assert.strictEqual(sections[0].checks.length, 5);
    assert.ok(sections[1].title.startsWith('Folder '));
  });
});
