import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

suite('install', () => {
  test('enable then disable', async () => {
    const ext = vscode.extensions.getExtension('local.claude-review')!;
    await ext.activate();
    const folder = vscode.workspace.workspaceFolders![0];
    const file = path.join(folder.uri.fsPath, '.claude', 'settings.local.json');
    const real = (p: string) => fs.realpathSync(p).toLowerCase();
    assert.ok(real(folder.uri.fsPath).startsWith(real(os.tmpdir())), 'workspace must be under tmpdir');
    fs.rmSync(path.dirname(file), { recursive: true, force: true });

    const w = vscode.window as any;
    const orig = w.showInformationMessage;
    w.showInformationMessage = async (_m: string, opts: any) => (opts && opts.modal ? 'Write' : undefined);
    try {
      await vscode.commands.executeCommand('claudeReview.enable');
      const s = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.deepStrictEqual(Object.keys(s.hooks).sort(), ['PreToolUse', 'Stop', 'UserPromptSubmit']);
      assert.ok(JSON.stringify(s).includes('--claude-review'));
      for (const ev of Object.keys(s.hooks)) {
        assert.strictEqual(s.hooks[ev].length, 1);
        assert.ok(s.hooks[ev][0].hooks[0].command.includes(`--claude-review ${ev}`));
      }

      await vscode.commands.executeCommand('claudeReview.disable');
      const after = fs.readFileSync(file, 'utf8');
      assert.ok(!after.includes('--claude-review'));
      assert.deepStrictEqual(JSON.parse(after), {});
    } finally {
      w.showInformationMessage = orig;
    }
  });

  test('malformed JSON untouched; disable without entries is a no-op', async () => {
    const folder = vscode.workspace.workspaceFolders![0];
    const file = path.join(folder.uri.fsPath, '.claude', 'settings.local.json');
    const real = (p: string) => fs.realpathSync(p).toLowerCase();
    assert.ok(real(folder.uri.fsPath).startsWith(real(os.tmpdir())), 'workspace must be under tmpdir');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const w = vscode.window as any;
    const origInfo = w.showInformationMessage;
    const origErr = w.showErrorMessage;
    const errors: string[] = [];
    w.showInformationMessage = async (_m: string, opts: any) => (opts && opts.modal ? 'Write' : undefined);
    w.showErrorMessage = async (m: string) => { errors.push(m); return undefined; };
    try {
      fs.writeFileSync(file, '{ // x');
      await vscode.commands.executeCommand('claudeReview.enable');
      assert.strictEqual(fs.readFileSync(file, 'utf8'), '{ // x');
      assert.strictEqual(errors.length, 1);

      const odd = '{\n\t"model":   "opus"\n}';
      fs.writeFileSync(file, odd);
      await vscode.commands.executeCommand('claudeReview.disable');
      assert.strictEqual(fs.readFileSync(file, 'utf8'), odd);
    } finally {
      w.showInformationMessage = origInfo;
      w.showErrorMessage = origErr;
    }
  });
});
