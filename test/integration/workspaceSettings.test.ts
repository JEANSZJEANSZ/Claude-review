import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

// A project can bring its own .vscode/settings.json. It must not decide where updates come from, whether they are
// installed without a question, which program is run, what the review leaves out, or when data of all projects is deleted.
suite('settings of a workspace', () => {
  const file = path.join(vscode.workspace.workspaceFolders![0].uri.fsPath, '.vscode', 'settings.json');
  const guarded = { 'update.url': 'https://example.invalid/metadata.json', 'update.mode': 'auto', 'commitMessage.claudePath': '/tmp/other-program', 'storage.pruneDays': 0.000001, trackBash: false, showBinaryFiles: false };
  const config = () => vscode.workspace.getConfiguration('claudeReview');

  teardown(() => fs.rmSync(path.dirname(file), { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));

  test('cannot change updates, the program that is run, what is tracked or how long data is kept', async function () {
    this.timeout(90000);
    assert.ok(!fs.existsSync(path.dirname(file)), 'the test workspace has no settings of its own');
    fs.mkdirSync(path.dirname(file));
    const all = { ...guarded, 'commitMessage.body': false }; // the last one is allowed: it shows that the file was read
    fs.writeFileSync(file, JSON.stringify(Object.fromEntries(Object.entries(all).map(([k, v]) => [`claudeReview.${k}`, v]))));
    const end = Date.now() + 60000;
    while (config().get('commitMessage.body') !== false) {
      assert.ok(Date.now() < end, 'VS Code did not read the workspace settings');
      await new Promise((r) => setTimeout(r, 50));
    }
    const taken = Object.entries(guarded).filter(([k, v]) => config().get(k) === v).map(([k]) => k);
    assert.deepStrictEqual(taken, []);
  });
});
