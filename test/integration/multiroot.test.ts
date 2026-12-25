import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { captureBaseline } from '../../src/hook/capture';
import { readState, writeState } from '../../src/hook/state';
import { storageDirFor } from '../../src/shared/paths';
import { retryTransient } from '../../src/shared/retry';

async function testApi(): Promise<any> {
  const ext = vscode.extensions.getExtension('JEANSZJEANSZ.claude-reviewer')!;
  return (await ext.activate())._test;
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 8000): Promise<void> {
  const end = Date.now() + timeoutMs * (process.env.CI ? 3 : 1);
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > end) throw new Error('waitFor: timed out');
    await new Promise((r) => setTimeout(r, 50));
  }
}

suite('multi-root', () => {
  test('multi-root workspace', async () => {
    const folders = vscode.workspace.workspaceFolders!;
    assert.strictEqual(folders.length, 2);
    const api = await testApi();
    try {
      for (const f of folders) {
        const dir = f.uri.fsPath;
        const storage = storageDirFor(dir, process.env);
        fs.writeFileSync(path.join(dir, 'a.txt'), 'before\n');
        await writeState(storage, true);
        await captureBaseline(dir, 'a.txt', process.env);
        fs.writeFileSync(path.join(dir, 'a.txt'), `after in ${f.name}\n`);
        await writeState(storage, false);
      }
      await waitFor(async () => {
        for (const s of api.stores.values()) await s.refresh();
        return [...api.stores.values()].every((s: any) => s.files.length === 1);
      });

      // Tree: one root node per folder, each holding its a.txt.
      const tree = api.tree as vscode.TreeDataProvider<string>;
      const roots = (await tree.getChildren()) ?? [];
      assert.strictEqual(roots.length, 2);
      const labels = async (el: string) => {
        const item = await tree.getTreeItem(el);
        return typeof item.label === 'string' ? item.label : item.label?.label;
      };
      assert.deepStrictEqual((await Promise.all(roots.map(labels))).sort(), folders.map((f) => f.name).sort());
      for (const r of roots) {
        const kids = (await tree.getChildren(r)) ?? [];
        assert.deepStrictEqual(await Promise.all(kids.map(labels)), ['a.txt']);
      }

      // Live overview panel shows a header per folder.
      await vscode.commands.executeCommand('claudeReview.openOverview');
      await waitFor(() => api.overview.html() !== undefined);
      await waitFor(() => folders.every((f) => api.overview.html()?.includes(`<div class="folder">${f.name}</div>`)));
    } finally {
      await vscode.commands.executeCommand('workbench.action.closeAllEditors');
      for (const f of folders) {
        const dir = f.uri.fsPath;
        await writeState(storageDirFor(dir, process.env), false);
        const baselines = path.join(storageDirFor(dir, process.env), 'baselines');
        for (const name of fs.existsSync(baselines) ? fs.readdirSync(baselines) : []) {
          await retryTransient(async () => fs.rmSync(path.join(baselines, name), { force: true }));
        }
        fs.rmSync(path.join(dir, 'a.txt'), { force: true });
      }
    }
  });
  suite('install across folders', () => {
    const w = vscode.window as any;
    const files = () => vscode.workspace.workspaceFolders!.map((f) => path.join(f.uri.fsPath, '.claude', 'settings.local.json'));
    const orig = { info: w.showInformationMessage, pick: w.showQuickPick, err: w.showErrorMessage };
    let infos: string[] = [];
    let errors: string[] = [];
    let pickItems: any[] = [];
    let pickAnswer: (items: any[]) => any[] | undefined = (items) => items.filter((i) => i.picked);
    let offerAnswer: string | undefined;
    setup(async () => {
      // Windows keeps a just-deleted .claude folder "delete pending" for a moment (EPERM on open): wait it out.
      await waitFor(() =>
        files().every((f) => {
          try {
            fs.mkdirSync(path.dirname(f), { recursive: true });
            fs.writeFileSync(f, '');
            fs.rmSync(path.dirname(f), { recursive: true, force: true });
            return !fs.existsSync(path.dirname(f));
          } catch {
            return false;
          }
        }),
      );
      infos = [];
      errors = [];
      pickItems = [];
      offerAnswer = undefined;
      pickAnswer = (items) => items.filter((i) => i.picked);
      w.showQuickPick = async (items: any[]) => { pickItems = items; return pickAnswer(items); };
      w.showErrorMessage = async (m: string) => { errors.push(m); return undefined; };
      w.showInformationMessage = async (m: string, ...rest: any[]) => {
        infos.push(m);
        if (rest[0] && rest[0].modal) return 'Write';
        return m.startsWith('Claude Reviewer is on in') ? offerAnswer : undefined;
      };
    });
    teardown(async () => {
      Object.assign(w, { showInformationMessage: orig.info, showQuickPick: orig.pick, showErrorMessage: orig.err });
      for (const f of files()) {
        await rmDir(path.dirname(f));
        await waitFor(() => !fs.existsSync(path.dirname(f))); // a delete-pending folder can linger on Windows
      }
    });
    const rmDir = (dir: string) => retryTransient(async () => fs.rmSync(dir, { recursive: true, force: true }), 10, 50);
    const hooked = (f: string) => fs.existsSync(f) && fs.readFileSync(f, 'utf8').includes('--claude-review');

    test('one Enable covers both folders; Disable lists only enabled ones', async () => {
      await testApi();
      await vscode.commands.executeCommand('claudeReview.enable');
      assert.strictEqual(pickItems.length, 2);
      assert.ok(pickItems.every((i) => i.picked), 'folders not yet enabled are pre-checked');
      assert.ok(files().every(hooked), 'both settings files written');
      assert.ok(infos.includes('Write hook entries to 2 folders?'));
      assert.ok(infos.some((m) => m.startsWith('Claude Reviewer enabled in alpha, beta')));

      // Enable again: both labelled, none pre-checked.
      await vscode.commands.executeCommand('claudeReview.enable');
      assert.ok(pickItems.every((i) => !i.picked && i.description.includes('(already enabled)')));

      // Disable only alpha.
      pickAnswer = (items) => items.filter((i) => i.folder.name === 'alpha');
      await vscode.commands.executeCommand('claudeReview.disable');
      assert.strictEqual(pickItems.length, 2);
      assert.ok(!fs.existsSync(files()[0]) && hooked(files()[1]));
      await vscode.commands.executeCommand('claudeReview.disable');
      assert.strictEqual(pickItems.length, 1, 'only enabled folders listed');
    });

    // VS Code hands back what an extension saved in globalState; a late answer replaces newer values with older ones.
    test('Disable takes away the files Enable made, also when VS Code hands back an older saved state', async () => {
      const api = await testApi();
      await vscode.commands.executeCommand('claudeReview.enable');
      assert.ok(files().every(hooked), 'both enabled');
      await api.storage.memento.update('claudeReview.createdSettingsFiles', {});
      await vscode.commands.executeCommand('claudeReview.disable');
      assert.deepStrictEqual(files().map((f) => fs.existsSync(f)), [false, false]);
    });

    test('a malformed folder is named; the other is still written', async () => {
      await retryTransient(async () => fs.mkdirSync(path.dirname(files()[1]), { recursive: true }), 20, 100);
      await retryTransient(async () => fs.writeFileSync(files()[1], '{ // x'));
      await vscode.commands.executeCommand('claudeReview.enable');
      assert.ok(hooked(files()[0]));
      assert.strictEqual(fs.readFileSync(files()[1], 'utf8'), '{ // x');
      assert.strictEqual(errors.length, 1);
      assert.ok(errors[0].includes('beta'));
    });

    test('Disable on two folders: Keep data for one, Delete for the other, through the real flow', async () => {
      const api = await testApi();
      const [alpha, beta] = vscode.workspace.workspaceFolders!;
      const sd = (f: vscode.WorkspaceFolder) => storageDirFor(f.uri.fsPath, process.env);
      const count = (f: vscode.WorkspaceFolder) => {
        const d = path.join(sd(f), 'baselines');
        return fs.existsSync(d) ? fs.readdirSync(d).filter((n) => n.endsWith('.json')).length : 0;
      };
      const made: string[] = [];
      try {
        await vscode.commands.executeCommand('claudeReview.enable');
        assert.ok(files().every(hooked), 'both enabled');
        // alpha gets 1 pending file, beta 2: the prompt's count tells the folders apart.
        for (const [f, n] of [[alpha, 1], [beta, 2]] as const) {
          for (let i = 0; i < n; i++) {
            const rel = `k${i}.txt`;
            fs.writeFileSync(path.join(f.uri.fsPath, rel), 'before\n');
            made.push(path.join(f.uri.fsPath, rel));
            await captureBaseline(f.uri.fsPath, rel, process.env);
            fs.writeFileSync(path.join(f.uri.fsPath, rel), 'after\n');
          }
        }
        assert.deepStrictEqual([count(alpha), count(beta)], [1, 2]);
        const asked: number[] = [];
        api.storage.setDisablePrompt(async (n: number) => (asked.push(n), n === 1 ? 'Keep data' : 'Delete'));
        await vscode.commands.executeCommand('claudeReview.disable');
        assert.deepStrictEqual(asked.sort(), [1, 2]);
        assert.ok(!fs.existsSync(files()[0]) && !fs.existsSync(files()[1]), 'both folders disabled');
        assert.strictEqual(count(alpha), 1, 'alpha data kept');
        assert.strictEqual(count(beta), 0, 'beta data deleted');
      } finally {
        api.storage.setDisablePrompt(undefined);
        for (const m of made) fs.rmSync(m, { force: true });
        for (const f of [alpha, beta]) {
          const d = path.join(sd(f), 'baselines');
          for (const n of fs.existsSync(d) ? fs.readdirSync(d) : []) await retryTransient(async () => fs.rmSync(path.join(d, n), { force: true }));
        }
      }
    });

    test('Disable on two folders while Claude runs in one', async () => {
      const api = await testApi();
      const [alpha, beta] = vscode.workspace.workspaceFolders!;
      const sd = (f: vscode.WorkspaceFolder) => storageDirFor(f.uri.fsPath, process.env);
      const count = (f: vscode.WorkspaceFolder) => {
        const d = path.join(sd(f), 'baselines');
        return fs.existsSync(d) ? fs.readdirSync(d).filter((n) => n.endsWith('.json')).length : 0;
      };
      const made: string[] = [];
      try {
        await vscode.commands.executeCommand('claudeReview.enable');
        assert.ok(files().every(hooked), 'both enabled');
        // alpha gets 1 pending file, beta 2: the prompt's count tells the folders apart.
        for (const [f, n] of [[alpha, 1], [beta, 2]] as const) {
          for (let i = 0; i < n; i++) {
            const rel = `r${i}.txt`;
            fs.writeFileSync(path.join(f.uri.fsPath, rel), 'before\n');
            made.push(path.join(f.uri.fsPath, rel));
            await captureBaseline(f.uri.fsPath, rel, process.env);
            fs.writeFileSync(path.join(f.uri.fsPath, rel), 'after\n');
          }
        }
        assert.deepStrictEqual([count(alpha), count(beta)], [1, 2]);
        await writeState(sd(beta), true);
        const settingsBefore = fs.readFileSync(files()[1], 'utf8');
        const asked: number[] = [];
        api.storage.setDisablePrompt(async (n: number) => (asked.push(n), 'Delete'));
        infos = [];
        await vscode.commands.executeCommand('claudeReview.disable');

        assert.deepStrictEqual(asked, [1], 'asked about alpha only');
        assert.ok(!fs.existsSync(files()[0]), `alpha is disabled; messages: ${JSON.stringify([infos, errors])}; file: ${fs.existsSync(files()[0]) ? fs.readFileSync(files()[0], 'utf8').slice(0, 80) : 'gone'}`);
        assert.strictEqual(count(alpha), 0, 'alpha data deleted');
        assert.strictEqual(fs.readFileSync(files()[1], 'utf8'), settingsBefore, 'beta keeps its hooks: the running turn still needs its Stop hook');
        assert.strictEqual(count(beta), 2, 'beta data kept');
        assert.strictEqual((await readState(sd(beta))).running, true, 'beta still counts as running');
        assert.deepStrictEqual(infos.filter((m) => m.includes('disabled in')), [
          'Claude Reviewer: not disabled in beta (Claude is running). Try again when Claude has finished.',
          'Claude Reviewer disabled in alpha.',
        ]);
        assert.deepStrictEqual(errors, []);
      } finally {
        api.storage.setDisablePrompt(undefined);
        for (const m of made) fs.rmSync(m, { force: true });
        for (const f of [alpha, beta]) {
          const d = path.join(sd(f), 'baselines');
          for (const n of fs.existsSync(d) ? fs.readdirSync(d) : []) await retryTransient(async () => fs.rmSync(path.join(d, n), { force: true }));
        }
        // Nothing is pending any more before the turn ends, so the review tab does not open.
        for (const s of api.stores.values()) await s.refresh();
        await writeState(sd(beta), false);
        await waitFor(async () => {
          for (const s of api.stores.values()) await s.refresh();
          return [...api.stores.values()].every((s: any) => !s.running);
        });
      }
    });

    test('offer when a folder is added; Enable writes it; Don\'t Ask is remembered', async () => {
      const folders = vscode.workspace.workspaceFolders!;
      const beta = folders[1];
      const readd = async () => {
        const uri = beta.uri;
        await waitFor(() => vscode.workspace.updateWorkspaceFolders(1, 1));
        await waitFor(() => vscode.workspace.workspaceFolders!.length === 1);
        await waitFor(() => vscode.workspace.updateWorkspaceFolders(1, 0, { uri, name: beta.name }));
        await waitFor(() => vscode.workspace.workspaceFolders!.length === 2);
      };
      pickAnswer = (items) => items.filter((i) => i.folder.name === 'alpha');
      await vscode.commands.executeCommand('claudeReview.enable');
      assert.ok(hooked(files()[0]) && !hooked(files()[1]));

      offerAnswer = 'Enable';
      await readd();
      await waitFor(() => hooked(files()[1]));
      assert.ok(infos.includes('Claude Reviewer is on in alpha but not in beta. Enable there too?'));

      await vscode.commands.executeCommand('claudeReview.disable');
      await rmDir(path.dirname(files()[1]));
      pickAnswer = (items) => items.filter((i) => i.folder.name === 'alpha');
      await vscode.commands.executeCommand('claudeReview.enable');
      infos = [];
      offerAnswer = "Don't Ask for beta";
      await readd();
      await waitFor(() => infos.some((m) => m.startsWith('Claude Reviewer is on in')));
      const { memento } = (await testApi()).storage;
      await waitFor(() => memento.get('claudeReview.noOfferFolders', []).length > 0); // the answer is saved
      await memento.update('claudeReview.noOfferFolders', []); // VS Code hands back an older saved state
      infos = [];
      await readd();
      await new Promise((r) => setTimeout(r, 500));
      assert.ok(!infos.some((m) => m.startsWith('Claude Reviewer is on in')), 'no second offer after Don\'t Ask');
    });
  });
});
