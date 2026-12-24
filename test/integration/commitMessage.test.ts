import * as assert from 'assert';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { NO_REPO, badClaudePathError, generateWithCli, whichOnPath } from '../../src/commitMsg/command';
import { NO_CHANGES } from '../../src/commitMsg/generate';

const COMMAND = 'claudeReview.generateCommitMessage';

async function testApi(): Promise<any> {
  const ext = vscode.extensions.getExtension('MarqoChocolate.claude-review')!;
  return (await ext.activate())._test;
}

async function gitApi(): Promise<any> {
  const ext = vscode.extensions.getExtension<any>('vscode.git')!;
  const exports = ext.isActive ? ext.exports : await ext.activate();
  return exports.getAPI(1);
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 10000): Promise<void> {
  const end = Date.now() + timeoutMs * (process.env.CI ? 3 : 1);
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > end) throw new Error('waitFor: timed out');
    await new Promise((r) => setTimeout(r, 50));
  }
}

const same = (a: string, b: string) => {
  const n = (p: string) => fs.realpathSync.native(p).toLowerCase();
  return n(a) === n(b);
};

suite('generate commit message', () => {
  let dir: string;
  let repo: any;
  let gitApiRef: any;
  let calls: { root: string; opts: any }[];

  const stub = (result: object) => async (root: string, opts: any) => {
    calls.push({ root, opts });
    return result;
  };
  const ok = (message: string) => ({ message, retried: false, autoFixed: false, costUsd: 0.0008 });

  suiteSetup(async function () {
    this.timeout(60000);
    dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'claude-review-commit-')));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
    git('init', '-q');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test');
    fs.writeFileSync(path.join(dir, 'greet.ts'), 'export const hi = 1;\n');
    git('add', 'greet.ts');
    const api = await gitApi();
    gitApiRef = api;
    repo = await api.openRepository(vscode.Uri.file(dir));
    assert.ok(repo, 'git opened the temp repository');
    await waitFor(() => api.repositories.some((r: any) => same(r.rootUri.fsPath, dir)));
  });

  suiteTeardown(async () => {
    if (!dir) return;
    // Close the repo in the git API if this version exposes close(); otherwise a no-op.
    try {
      const open = gitApiRef?.repositories?.find((r: any) => same(r.rootUri.fsPath, dir));
      await open?.close?.();
    } catch {
      // best effort
    }
    // git may still hold handles on Windows: a leftover temp dir is harmless.
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // best effort
    }
  });

  setup(async () => {
    calls = [];
    repo.inputBox.value = '';
  });

  teardown(async () => {
    (await testApi()).commitMessage.setGenerate();
    repo.inputBox.value = '';
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  test('fills the Source Control input box of the repo it was invoked from', async () => {
    const t = await testApi();
    t.commitMessage.setGenerate(stub(ok('feat(greet): add greeting constant')));
    await vscode.commands.executeCommand(COMMAND, { rootUri: repo.rootUri });
    assert.strictEqual(repo.inputBox.value, 'feat(greet): add greeting constant');
    assert.strictEqual(calls.length, 1);
    assert.ok(same(calls[0].root, dir), `generate ran for ${calls[0].root}`);
    // Defaults, and a cwd outside every workspace folder: <storageRoot>/commit-msg, created on demand.
    assert.strictEqual(calls[0].opts.model, 'haiku');
    assert.strictEqual(calls[0].opts.withBody, true);
    assert.strictEqual(calls[0].opts.cwd, path.join(process.env.CLAUDE_REVIEW_HOME!, 'commit-msg'));
    assert.ok(fs.statSync(calls[0].opts.cwd).isDirectory());
    assert.ok(calls[0].opts.signal instanceof AbortSignal);
  });

  test('a non-empty box is kept when the user answers Keep mine', async () => {
    const t = await testApi();
    repo.inputBox.value = 'my own message';
    t.commitMessage.setGenerate(stub(ok('fix: something else')), 'Keep mine');
    await vscode.commands.executeCommand(COMMAND, { rootUri: repo.rootUri });
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(repo.inputBox.value, 'my own message');
  });

  test('a non-empty box is replaced when the user answers Replace', async () => {
    const t = await testApi();
    repo.inputBox.value = 'my own message';
    t.commitMessage.setGenerate(stub(ok('fix: replace it')), 'Replace');
    await vscode.commands.executeCommand(COMMAND, { rootUri: repo.rootUri });
    assert.strictEqual(repo.inputBox.value, 'fix: replace it');
  });

  test('an error leaves the box untouched', async () => {
    const t = await testApi();
    repo.inputBox.value = 'draft';
    t.commitMessage.setGenerate(stub({ error: 'Not logged in · Please run /login' }), 'Replace');
    await vscode.commands.executeCommand(COMMAND, { rootUri: repo.rootUri });
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(repo.inputBox.value, 'draft');
  });

  test('cancelling aborts the run, leaves the box untouched and frees the next click', async () => {
    const t = await testApi();
    repo.inputBox.value = 'draft';
    let seen: AbortSignal | undefined;
    t.commitMessage.setGenerate((root: string, opts: any) => {
      calls.push({ root, opts });
      seen = opts.signal;
      // Like runClaude: settles only when the signal aborts.
      return new Promise((resolve) => opts.signal.addEventListener('abort', () => resolve({ error: 'Cancelled.' })));
    }, 'Replace');
    const run = vscode.commands.executeCommand(COMMAND, { rootUri: repo.rootUri });
    await waitFor(() => calls.length === 1);
    assert.strictEqual(t.commitMessage.cancel(), true);
    await run;
    assert.strictEqual(seen!.aborted, true);
    assert.strictEqual(repo.inputBox.value, 'draft');
    assert.strictEqual(t.commitMessage.cancel(), false, 'nothing left running');
    // Not stuck busy: the next click runs.
    t.commitMessage.setGenerate(stub(ok('fix: after cancel')), 'Replace');
    await vscode.commands.executeCommand(COMMAND, { rootUri: repo.rootUri });
    assert.strictEqual(repo.inputBox.value, 'fix: after cancel');
  });

  test('commit message settings reach the pipeline', async () => {
    const t = await testApi();
    const cfg = () => vscode.workspace.getConfiguration('claudeReview.commitMessage');
    await cfg().update('model', 'sonnet', vscode.ConfigurationTarget.Global);
    await cfg().update('body', false, vscode.ConfigurationTarget.Global);
    try {
      t.commitMessage.setGenerate(stub(ok('chore: x')));
      await vscode.commands.executeCommand(COMMAND, { rootUri: repo.rootUri });
      assert.strictEqual(calls[0].opts.model, 'sonnet');
      assert.strictEqual(calls[0].opts.withBody, false);
    } finally {
      await cfg().update('model', undefined, vscode.ConfigurationTarget.Global);
      await cfg().update('body', undefined, vscode.ConfigurationTarget.Global);
    }
  });

  test('an unknown model setting falls back to haiku', async () => {
    const t = await testApi();
    const cfg = () => vscode.workspace.getConfiguration('claudeReview.commitMessage');
    await cfg().update('model', 'gpt-9', vscode.ConfigurationTarget.Global);
    try {
      t.commitMessage.setGenerate(stub(ok('chore: x')));
      await vscode.commands.executeCommand(COMMAND, { rootUri: repo.rootUri });
      assert.strictEqual(calls[0].opts.model, 'haiku');
    } finally {
      await cfg().update('model', undefined, vscode.ConfigurationTarget.Global);
    }
  });

  test('a click while a run is in flight shows an information message', async () => {
    const t = await testApi();
    const shown: string[] = [];
    const orig = vscode.window.showInformationMessage;
    (vscode.window as any).showInformationMessage = (m: string) => { shown.push(m); return Promise.resolve(undefined); };
    try {
      t.commitMessage.setGenerate((root: string, opts: any) => {
        calls.push({ root, opts });
        return new Promise((resolve) => opts.signal.addEventListener('abort', () => resolve({ error: 'Cancelled.' })));
      }, 'Replace');
      const run = vscode.commands.executeCommand(COMMAND, { rootUri: repo.rootUri });
      await waitFor(() => calls.length === 1);
      await vscode.commands.executeCommand(COMMAND, { rootUri: repo.rootUri });
      assert.deepStrictEqual(shown, ['Already writing a commit message.']);
      assert.strictEqual(calls.length, 1);
      t.commitMessage.cancel();
      await run;
    } finally {
      (vscode.window as any).showInformationMessage = orig;
    }
  });

  test('claudePath is declared machine-scoped so workspace settings cannot set it', () => {
    const pkg = vscode.extensions.getExtension('MarqoChocolate.claude-review')!.packageJSON;
    const props = pkg.contributes.configuration.properties;
    assert.strictEqual(props['claudeReview.commitMessage.claudePath'].scope, 'machine');
    const menu = pkg.contributes.menus['scm/title'].find((m: any) => m.command === COMMAND);
    assert.deepStrictEqual(menu, { command: COMMAND, when: 'scmProvider == git', group: 'navigation@9' });
  });

  test('run with no arguments (Command Palette): the only repository is used', async () => {
    (await testApi()).commitMessage.setGenerate(stub(ok('test: from the palette')));
    await vscode.commands.executeCommand(COMMAND);
    assert.strictEqual(repo.inputBox.value, 'test: from the palette');
    assert.strictEqual(calls.length, 1);
  });

  test('no changes to describe is shown as information, with the box untouched', async () => {
    const t = await testApi();
    const info: string[] = [];
    const errors: string[] = [];
    const origInfo = vscode.window.showInformationMessage;
    const origErr = vscode.window.showErrorMessage;
    (vscode.window as any).showInformationMessage = (m: string) => { info.push(m); return Promise.resolve(undefined); };
    (vscode.window as any).showErrorMessage = (m: string) => { errors.push(m); return Promise.resolve(undefined); };
    try {
      repo.inputBox.value = 'draft';
      t.commitMessage.setGenerate(stub({ error: NO_CHANGES }), 'Replace');
      await vscode.commands.executeCommand(COMMAND, { rootUri: repo.rootUri });
      assert.deepStrictEqual(info, [NO_CHANGES]);
      assert.deepStrictEqual(errors, []);
      assert.strictEqual(repo.inputBox.value, 'draft');
    } finally {
      (vscode.window as any).showInformationMessage = origInfo;
      (vscode.window as any).showErrorMessage = origErr;
    }
  });

  test('"No git repository is open." is shown as information, not as an error', async () => {
    const t = await testApi();
    const info: string[] = [];
    const errors: string[] = [];
    const origInfo = vscode.window.showInformationMessage;
    const origErr = vscode.window.showErrorMessage;
    (vscode.window as any).showInformationMessage = (m: string) => { info.push(m); return Promise.resolve(undefined); };
    (vscode.window as any).showErrorMessage = (m: string) => { errors.push(m); return Promise.resolve(undefined); };
    try {
      t.commitMessage.setGenerate(stub({ error: NO_REPO }), 'Replace');
      await vscode.commands.executeCommand(COMMAND, { rootUri: repo.rootUri });
      assert.deepStrictEqual(info, [NO_REPO]);
      assert.deepStrictEqual(errors, []);
    } finally {
      (vscode.window as any).showInformationMessage = origInfo;
      (vscode.window as any).showErrorMessage = origErr;
    }
  });

  test('other errors still show an error message with a Show Log button', async () => {
    const t = await testApi();
    const info: string[] = [];
    const errors: { message: string; buttons: string[] }[] = [];
    const origInfo = vscode.window.showInformationMessage;
    const origErr = vscode.window.showErrorMessage;
    (vscode.window as any).showInformationMessage = (m: string) => { info.push(m); return Promise.resolve(undefined); };
    (vscode.window as any).showErrorMessage = (m: string, ...buttons: string[]) => { errors.push({ message: m, buttons }); return Promise.resolve(undefined); };
    try {
      t.commitMessage.setGenerate(stub({ error: 'Not logged in · Please run /login' }));
      await vscode.commands.executeCommand(COMMAND, { rootUri: repo.rootUri });
      assert.deepStrictEqual(info, []);
      assert.deepStrictEqual(errors, [{ message: 'Not logged in · Please run /login', buttons: ['Show Log'] }]);
    } finally {
      (vscode.window as any).showInformationMessage = origInfo;
      (vscode.window as any).showErrorMessage = origErr;
    }
  });

  test('a claudePath that is not a runnable CLI is reported by name', async () => {
    const cfg = () => vscode.workspace.getConfiguration('claudeReview.commitMessage');
    const opts = { model: 'haiku', withBody: true, cwd: dir, signal: new AbortController().signal };
    for (const setting of [dir, path.join(dir, 'no-such-dir', 'claude.exe')]) {
      await cfg().update('claudePath', setting, vscode.ConfigurationTarget.Global);
      try {
        const r = await generateWithCli(dir, opts);
        assert.deepStrictEqual(r, { error: badClaudePathError(setting) });
      } finally {
        await cfg().update('claudePath', undefined, vscode.ConfigurationTarget.Global);
      }
    }
  });

  test('whichOnPath strips quotes from PATH entries and skips empty ones', () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-review-path-'));
    const name = 'claude-review-probe-bin';
    const origPath = process.env.PATH;
    try {
      fs.writeFileSync(path.join(folder, name), '', { mode: 0o755 });
      process.env.PATH = ['', `"${folder}"`, '', ''].join(path.delimiter);
      assert.strictEqual(whichOnPath(name), path.join(folder, name));
      assert.strictEqual(whichOnPath('claude-review-no-such-binary'), undefined);
    } finally {
      process.env.PATH = origPath;
      fs.rmSync(folder, { recursive: true, force: true });
    }
  });
});
