import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { retryTransient } from '../../src/shared/retry';

// Windows can hold a just-watched folder briefly (EPERM): retry like the extension does.
const rmDir = (dir: string) => retryTransient(async () => fs.rmSync(dir, { recursive: true, force: true }), 10, 50);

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
      assert.ok(!fs.existsSync(file), 'the file Enable created is removed again');
      assert.ok(!fs.existsSync(path.dirname(file)), 'and so is the .claude folder Enable created');
    } finally {
      w.showInformationMessage = orig;
    }
  });

  test('disable keeps a settings file the user had before enable, and one the user added to', async () => {
    const folder = vscode.workspace.workspaceFolders![0];
    const file = path.join(folder.uri.fsPath, '.claude', 'settings.local.json');
    const real = (p: string) => fs.realpathSync(p).toLowerCase();
    assert.ok(real(folder.uri.fsPath).startsWith(real(os.tmpdir())), 'workspace must be under tmpdir');
    const w = vscode.window as any;
    const orig = w.showInformationMessage;
    w.showInformationMessage = async (_m: string, opts: any) => (opts && opts.modal ? 'Write' : undefined);
    try {
      // The user's own (empty) file: Disable leaves it as {}.
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '{}');
      await vscode.commands.executeCommand('claudeReview.enable');
      assert.ok(fs.readFileSync(file, 'utf8').includes('--claude-review'));
      await vscode.commands.executeCommand('claudeReview.disable');
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {});

      // Created by Enable, then the user added a setting: Disable keeps the file with that setting.
      await rmDir(path.dirname(file));
      await vscode.commands.executeCommand('claudeReview.enable');
      const s = JSON.parse(fs.readFileSync(file, 'utf8'));
      fs.writeFileSync(file, JSON.stringify({ ...s, model: 'opus' }));
      await vscode.commands.executeCommand('claudeReview.disable');
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { model: 'opus' });
    } finally {
      w.showInformationMessage = orig;
      await rmDir(path.dirname(file));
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
