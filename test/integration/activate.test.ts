import * as assert from 'assert';
import * as vscode from 'vscode';
suite('activation', () => {
  test('extension activates', async () => {
    const ext = vscode.extensions.getExtension('MarqoChocolate.claude-review')!;
    await ext.activate();
    assert.strictEqual(ext.isActive, true);
  });
});
