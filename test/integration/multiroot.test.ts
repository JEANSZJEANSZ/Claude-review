import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { captureBaseline } from '../../src/hook/capture';
import { writeState } from '../../src/hook/state';
import { storageDirFor } from '../../src/shared/paths';
import { buildOverviewModel, renderOverviewHtml } from '../../src/ui/overviewModel';

async function testApi(): Promise<any> {
  const ext = vscode.extensions.getExtension('local.claude-review')!;
  return (await ext.activate())._test;
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 8000): Promise<void> {
  const end = Date.now() + timeoutMs;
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
    assert.deepStrictEqual(
      (await Promise.all(roots.map(labels))).sort(),
      folders.map((f) => f.name).sort(),
    );
    for (const r of roots) {
      const kids = (await tree.getChildren(r)) ?? [];
      assert.deepStrictEqual(await Promise.all(kids.map(labels)), ['a.txt']);
    }

    // Overview tab model renders a header per folder.
    const pending = [...api.stores.entries()].flatMap(([key, s]: [string, any]) => {
      const folder = folders.find((f) => f.uri.toString() === key)!;
      return s.files.map((file: any) => ({ folderKey: key, folderName: folder.name, file }));
    });
    const html = renderOverviewHtml(buildOverviewModel(false, pending), 'n', 'csp');
    for (const f of folders) assert.ok(html.includes(`<div class="folder">${f.name}</div>`), f.name);
  });
});
