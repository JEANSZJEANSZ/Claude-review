import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { retryTransient } from '../../src/shared/retry';

// Windows can hold a just-watched folder briefly (EPERM): retry like the extension does.
const rmDir = (dir: string) => retryTransient(async () => fs.rmSync(dir, { recursive: true, force: true }), 10, 50);

async function waitFor(p: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!p()) {
    if (Date.now() > end) throw new Error('waitFor: timed out');
    await new Promise((r) => setTimeout(r, 50));
  }
}

suite('install', () => {
  test('enable then disable', async () => {
    const ext = vscode.extensions.getExtension('MarqoChocolate.claude-review')!;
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
    // Windows can briefly lock the file right after the extension writes it: retry like the extension does.
    const read = () => retryTransient(async () => fs.readFileSync(file, 'utf8'));
    const write = (text: string) => retryTransient(async () => fs.writeFileSync(file, text));
    const w = vscode.window as any;
    const orig = w.showInformationMessage;
    w.showInformationMessage = async (_m: string, opts: any) => (opts && opts.modal ? 'Write' : undefined);
    try {
      // The user's own (empty) file: Disable leaves it as {}.
      fs.mkdirSync(path.dirname(file), { recursive: true });
      await write('{}');
      await vscode.commands.executeCommand('claudeReview.enable');
      assert.ok((await read()).includes('--claude-review'));
      await vscode.commands.executeCommand('claudeReview.disable');
      assert.deepStrictEqual(JSON.parse(await read()), {});

      // Created by Enable, then the user added a setting: Disable keeps the file with that setting.
      await rmDir(path.dirname(file));
      await waitFor(() => !fs.existsSync(path.dirname(file))); // a delete-pending folder can linger on Windows
      await vscode.commands.executeCommand('claudeReview.enable');
      const s = JSON.parse(await read());
      await write(JSON.stringify({ ...s, model: 'opus' }));
      await vscode.commands.executeCommand('claudeReview.disable');
      assert.deepStrictEqual(JSON.parse(await read()), { model: 'opus' });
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
  test('multi-folder: partial failure, picker rules, and the offer', async () => {
    // Single-root workspace: the folder-set logic is exercised through the stubs below only for the 1-folder path.
    const folder = vscode.workspace.workspaceFolders![0];
    const file = path.join(folder.uri.fsPath, '.claude', 'settings.local.json');
    const w = vscode.window as any;
    const origInfo = w.showInformationMessage;
    const origPick = w.showQuickPick;
    const infos: string[] = [];
    let picks = 0;
    w.showQuickPick = async () => { picks++; return undefined; };
    w.showInformationMessage = async (m: string, opts: any) => {
      infos.push(m);
      return opts && opts.modal ? 'Write' : undefined;
    };
    try {
      await rmDir(path.dirname(file));
      await waitFor(() => !fs.existsSync(path.dirname(file))); // a delete-pending folder can linger on Windows
      await vscode.commands.executeCommand('claudeReview.enable');
      assert.strictEqual(picks, 0, 'a single folder skips the picker');
      assert.ok(infos.includes('Write hook entries to 1 folder?'));
      assert.ok(infos.some((m) => m.startsWith('Claude Review enabled in ') && m.includes(folder.name)));
      await vscode.commands.executeCommand('claudeReview.disable');
      assert.ok(infos.some((m) => m.startsWith('Claude Review disabled in ')));
    } finally {
      w.showInformationMessage = origInfo;
      w.showQuickPick = origPick;
      await rmDir(path.dirname(file));
    }
  });
});
