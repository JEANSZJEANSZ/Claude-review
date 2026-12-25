import * as assert from 'assert';
import * as vscode from 'vscode';
suite('activation', () => {
  test('extension activates', async () => {
    const ext = vscode.extensions.getExtension('JEANSZJEANSZ.claude-reviewer')!;
    await ext.activate();
    assert.strictEqual(ext.isActive, true);
  });
});
