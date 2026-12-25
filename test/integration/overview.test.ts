import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { captureBaseline } from '../../src/hook/capture';
import { writeState } from '../../src/hook/state';
import { storageDirFor } from '../../src/shared/paths';
import { retryTransient } from '../../src/shared/retry';

async function testApi(): Promise<any> {
  const ext = vscode.extensions.getExtension('JEANSZJEANSZ.claude-reviewer')!;
  return (await ext.activate())._test;
}

const wsDir = () => vscode.workspace.workspaceFolders![0].uri.fsPath;
const folderKey = () => vscode.workspace.workspaceFolders![0].uri.toString();
const storage = () => storageDirFor(wsDir(), process.env);
const read = (rel: string) => fs.readFileSync(path.join(wsDir(), rel), 'utf8');

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 8000): Promise<void> {
  const end = Date.now() + timeoutMs * (process.env.CI ? 3 : 1);
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > end) throw new Error('waitFor: timed out');
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function simulateClaude(opts: { modify?: string; create?: string }): Promise<void> {
  const ws = wsDir();
  await writeState(storage(), true);
  // A real turn lasts long enough for the extension to observe running=true; wait for it.
  const api = await testApi();
  await waitFor(() => [...api.stores.values()].every((s: any) => s.running));
  try {
    for (const rel of [opts.modify, opts.create]) if (rel) await captureBaseline(ws, rel, process.env);
    if (opts.modify) fs.writeFileSync(path.join(ws, opts.modify), 'changed by claude\n');
    if (opts.create) fs.writeFileSync(path.join(ws, opts.create), 'brand new\n');
  } finally {
    await writeState(storage(), false);
  }
}

const overviewTabs = () =>
  vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter((t) => t.input instanceof vscode.TabInputWebview && t.label === 'Claude Reviewer');

const pendingCount = async () => {
  const api = await testApi();
  return [...api.stores.values()].reduce((n: number, s: any) => n + s.files.length, 0);
};

suite('review overview tab', () => {
  const w = vscode.window as any;

  async function closeOverview(): Promise<void> {
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await waitFor(() => overviewTabs().length === 0);
  }

  setup(async () => {
    await vscode.workspace.getConfiguration('claudeReview').update('openOverviewOnStop', undefined, vscode.ConfigurationTarget.Global);
    await closeOverview();
    const baselines = path.join(storage(), 'baselines');
    for (const name of fs.existsSync(baselines) ? fs.readdirSync(baselines) : []) {
      await retryTransient(async () => fs.rmSync(path.join(baselines, name), { force: true }));
    }
    await writeState(storage(), false);
    fs.writeFileSync(path.join(wsDir(), 'a.txt'), 'original\n');
    fs.rmSync(path.join(wsDir(), 'new.txt'), { force: true });
    const api = await testApi();
    for (const s of api.stores.values()) await s.refresh();
    await waitFor(async () => (await pendingCount()) === 0);
    await closeOverview();
  });

  teardown(async () => {
    await vscode.workspace.getConfiguration('claudeReview').update('openOverviewOnStop', undefined, vscode.ConfigurationTarget.Global);
    await closeOverview();
  });

  test('opens on Stop when pending', async () => {
    await simulateClaude({ modify: 'a.txt', create: 'new.txt' });
    await waitFor(() => overviewTabs().length === 1);
    assert.strictEqual(overviewTabs()[0].label, 'Claude Reviewer');
    assert.ok((await testApi()).overview.panel.isOpen);
  });

  test('does not open on Stop when nothing pending', async () => {
    await writeState(storage(), true);
    const api = await testApi();
    await waitFor(() => [...api.stores.values()].every((s: any) => s.running));
    await writeState(storage(), false);
    await new Promise((r) => setTimeout(r, 800));
    assert.strictEqual(overviewTabs().length, 0);
  });

  test('does not open when openOverviewOnStop is false', async () => {
    await vscode.workspace.getConfiguration('claudeReview').update('openOverviewOnStop', false, vscode.ConfigurationTarget.Global);
    await simulateClaude({ modify: 'a.txt' });
    await waitFor(async () => (await pendingCount()) === 1);
    await new Promise((r) => setTimeout(r, 800));
    assert.strictEqual(overviewTabs().length, 0);
  });

  test('does not reopen after user closes it without a new turn', async () => {
    await simulateClaude({ modify: 'a.txt', create: 'new.txt' });
    await waitFor(() => overviewTabs().length === 1);
    await closeOverview();
    const api = await testApi();
    for (const s of api.stores.values()) await s.refresh();
    await new Promise((r) => setTimeout(r, 600));
    assert.strictEqual(overviewTabs().length, 0);
  });

  test('single instance', async () => {
    await simulateClaude({ modify: 'a.txt' });
    await waitFor(async () => (await pendingCount()) === 1);
    await vscode.commands.executeCommand('claudeReview.openOverview');
    await vscode.commands.executeCommand('claudeReview.openOverview');
    await waitFor(() => overviewTabs().length >= 1);
    assert.strictEqual(overviewTabs().length, 1);
  });

  test('review tab and the diff it opens are tabs in the same group (no split)', async () => {
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(path.join(wsDir(), 'a.txt')), vscode.ViewColumn.One);
    await simulateClaude({ modify: 'a.txt' });
    await waitFor(() => overviewTabs().length === 1);
    assert.strictEqual(vscode.window.tabGroups.all.length, 1, 'review tab opens in the existing group');
    const groupsBefore = vscode.window.tabGroups.all.length;
    const overviewGroup = vscode.window.tabGroups.all.find((g) => g.tabs.some((t) => t.label === 'Claude Reviewer'))!;
    (await testApi()).overview.post({ type: 'open', folderKey: folderKey(), relPath: 'a.txt' });
    const diffTab = () =>
      vscode.window.tabGroups.all
        .flatMap((g) => g.tabs.map((t) => ({ g, t })))
        .find(({ t }) => t.input instanceof vscode.TabInputTextDiff && t.input.original.scheme === 'claude-review');
    await waitFor(() => !!diffTab());
    assert.strictEqual(diffTab()!.g.viewColumn, overviewGroup.viewColumn);
    assert.strictEqual(vscode.window.tabGroups.all.length, groupsBefore, 'no extra group created');
  });

  test('page shows the diff; keepHunk / undoHunk messages resolve one change', async () => {
    await simulateClaude({ modify: 'a.txt', create: 'new.txt' });
    await waitFor(() => overviewTabs().length === 1);
    const api = await testApi();
    await waitFor(() => (api.overview.html() ?? '').includes('changed by claude'));
    const html: string = api.overview.html();
    assert.ok(html.includes('class="line add"'));
    const hunkOf = (rel: string) => {
      const m = new RegExp(`data-action="keepHunk" data-folder="[^"]*" data-path="${rel.replace('.', '\\.')}" data-hunk="([^"]+)"`).exec(
        api.overview.html(),
      );
      return m?.[1];
    };
    const a = hunkOf('a.txt');
    assert.ok(a, 'a.txt has a Keep pill');
    api.overview.post({ type: 'keepHunk', folderKey: folderKey(), relPath: 'a.txt', hunkId: a });
    await waitFor(async () => (await pendingCount()) === 1);
    assert.strictEqual(read('a.txt'), 'changed by claude\n');
    const n = hunkOf('new.txt');
    assert.ok(n, 'new.txt has an Undo pill');
    api.overview.post({ type: 'undoHunk', folderKey: folderKey(), relPath: 'new.txt', hunkId: n });
    await waitFor(async () => (await pendingCount()) === 0);
    assert.ok(!fs.existsSync(path.join(wsDir(), 'new.txt')), 'rejecting every line of an added file removes it');
  });

  test('code on the page is syntax highlighted', async () => {
    const ws = wsDir();
    const rel = 'hl.ts';
    fs.writeFileSync(path.join(ws, rel), 'const a = 1;\n');
    const api = await testApi();
    await writeState(storage(), true);
    await waitFor(() => [...api.stores.values()].every((s: any) => s.running));
    try {
      await captureBaseline(ws, rel, process.env);
      fs.writeFileSync(path.join(ws, rel), 'const a = 2;\n');
    } finally {
      await writeState(storage(), false);
    }
    try {
      await waitFor(() => overviewTabs().length === 1);
      await waitFor(() => /<span class="t\d+">const<\/span>/.test(api.overview.html() ?? ''), 15000);
      assert.match(api.overview.html(), /\.t\d+\{color:#/);
      // What the page actually paints: the token's computed color must be its class's color.
      const painted = (): boolean => {
        const p = api.overview.probe();
        const rule = p && new RegExp(`\\.${p.cls}\\{color:#([0-9A-Fa-f]{6})`).exec(api.overview.html() ?? '');
        if (!p || !rule) return false;
        const [r, g, b] = [0, 2, 4].map((i) => parseInt(rule[1].slice(i, i + 2), 16));
        return p.rules > 0 && p.color === `rgb(${r}, ${g}, ${b})`;
      };
      await waitFor(painted, 15000);
    } finally {
      await retryTransient(async () => fs.rmSync(path.join(ws, rel), { force: true }));
    }
  });

  /** A turn that changes `count` code files, long enough that coloring them takes a moment. */
  async function codeTurn(count: number): Promise<void> {
    const ws = wsDir();
    const api = await testApi();
    await writeState(storage(), true);
    await waitFor(() => [...api.stores.values()].every((s: any) => s.running));
    try {
      for (let i = 0; i < count; i++) {
        const rel = `code/c${i}.ts`;
        const body = Array.from({ length: 300 }, (_, n) => `export const v${n}: number = ${n} + ${i}; // line ${Date.now()}\n`).join('');
        fs.mkdirSync(path.join(ws, 'code'), { recursive: true });
        fs.writeFileSync(path.join(ws, rel), body);
        await captureBaseline(ws, rel, process.env);
        fs.writeFileSync(path.join(ws, rel), `${body}const last = true;\n`);
      }
    } finally {
      await writeState(storage(), false);
    }
  }
  const removeCode = () => retryTransient(async () => fs.rmSync(path.join(wsDir(), 'code'), { recursive: true, force: true }));
  const colored = (html: string) => (html.match(/<span class="t\d+">last<\/span>/g) ?? []).length;

  test('opens at once on Stop with a progress bar, then shows all changes in color', async () => {
    const api = await testApi();
    try {
      await codeTurn(30);
      await waitFor(() => api.overview.panel.isOpen);
      assert.match(api.overview.html(), /<progress /, 'the tab says that it is working');
      await vscode.commands.executeCommand('claudeReview.openOverview'); // the user asks for it too: the same tab
      await waitFor(() => {
        const html: string = api.overview.html();
        const files = (html.match(/<section class="file"/g) ?? []).length;
        assert.ok(files === 0 || colored(html) === files, 'never a change without its colors');
        return files === 30;
      }, 20_000);
      assert.doesNotMatch(api.overview.html(), /<progress /);
      assert.strictEqual(overviewTabs().length, 1);
    } finally {
      await removeCode();
    }
  });

  test('Keep All on the page while it is still being prepared', async () => {
    const api = await testApi();
    try {
      await codeTurn(30);
      await waitFor(() => api.overview.panel.isOpen);
      await waitFor(async () => (await pendingCount()) === 30);
      assert.match(api.overview.html(), /<progress /);
      api.overview.post({ type: 'acceptAll' });
      await waitFor(async () => (await pendingCount()) === 0);
      await waitFor(() => !api.overview.panel.isOpen); // it closes by itself when nothing is left
    } finally {
      await removeCode();
    }
  });

  test('no highlighting while Claude runs; it comes on Stop', async () => {
    const ws = wsDir();
    const rel = 'later.ts';
    fs.writeFileSync(path.join(ws, rel), 'let later = 1;\n');
    const api = await testApi();
    try {
      await simulateClaude({ modify: 'a.txt' });
      await waitFor(() => overviewTabs().length === 1);
      await writeState(storage(), true);
      await waitFor(() => [...api.stores.values()].every((s: any) => s.running));
      try {
        await captureBaseline(ws, rel, process.env);
        fs.writeFileSync(path.join(ws, rel), 'let later = 2;\n');
        for (const s of api.stores.values()) await s.refresh();
        await waitFor(() => (api.overview.html() ?? '').includes('later.ts'));
        await new Promise((r) => setTimeout(r, 1500));
        assert.doesNotMatch(api.overview.html(), /<span class="t\d+">let<\/span>/, 'not tokenized during the turn');
      } finally {
        await writeState(storage(), false);
      }
      await waitFor(() => /<span class="t\d+">let<\/span>/.test(api.overview.html() ?? ''), 15000);
    } finally {
      await retryTransient(async () => fs.rmSync(path.join(ws, rel), { force: true }));
    }
  });

  test('a reloaded page is brought up to date', async () => {
    await simulateClaude({ modify: 'a.txt' });
    await waitFor(() => overviewTabs().length === 1);
    const api = await testApi();
    await waitFor(() => (api.overview.html() ?? '').includes('changed by claude'));
    const webview = (api.overview.panel as any).panel.webview;
    const posted: any[] = [];
    const orig = webview.postMessage;
    webview.postMessage = async (m: unknown) => (posted.push(m), true);
    try {
      fs.writeFileSync(path.join(wsDir(), 'a.txt'), 'changed again\n');
      for (const s of api.stores.values()) await s.refresh();
      await waitFor(() => posted.some((m) => m.type === 'render' && m.files.includes('changed again')));
      posted.length = 0;
      api.overview.post({ type: 'ready' });
      assert.strictEqual(posted.length, 1);
      assert.strictEqual(posted[0].type, 'render');
      assert.ok(posted[0].files.includes('changed again'), 'the reloaded page gets the current changes');
    } finally {
      webview.postMessage = orig;
    }
  });

  test('hunk messages with missing fields are ignored', async () => {
    await simulateClaude({ modify: 'a.txt' });
    await waitFor(() => overviewTabs().length === 1);
    const api = await testApi();
    api.overview.post({ type: 'keepHunk', folderKey: folderKey(), relPath: 'a.txt' });
    api.overview.post({ type: 'undoHunk', folderKey: folderKey(), hunkId: 'x' });
    await new Promise((r) => setTimeout(r, 300));
    assert.strictEqual(await pendingCount(), 1);
  });

  test('accept message accepts the file', async () => {
    await simulateClaude({ modify: 'a.txt' });
    await waitFor(() => overviewTabs().length === 1);
    (await testApi()).overview.post({ type: 'accept', folderKey: folderKey(), relPath: 'a.txt' });
    await waitFor(async () => (await pendingCount()) === 0);
    assert.strictEqual(read('a.txt'), 'changed by claude\n');
  });

  test('reject on added file asks to confirm', async () => {
    await simulateClaude({ create: 'new.txt' });
    await waitFor(() => overviewTabs().length === 1);
    const orig = w.showWarningMessage;
    const prompts: string[] = [];
    w.showWarningMessage = async (m: string) => {
      prompts.push(m);
      return undefined;
    };
    try {
      (await testApi()).overview.post({ type: 'reject', folderKey: folderKey(), relPath: 'new.txt' });
      await waitFor(() => prompts.length === 1);
    } finally {
      w.showWarningMessage = orig;
    }
    assert.ok(prompts[0].includes('will be deleted'));
    assert.ok(fs.existsSync(path.join(wsDir(), 'new.txt')));
  });

  test('accept targets the folder named by folderKey', async () => {
    await simulateClaude({ modify: 'a.txt' });
    await waitFor(() => overviewTabs().length === 1);
    const origInfo = w.showInformationMessage;
    w.showInformationMessage = async () => undefined;
    try {
      (await testApi()).overview.post({ type: 'accept', folderKey: 'file:///no/such/folder', relPath: 'a.txt' });
      await new Promise((r) => setTimeout(r, 500));
      assert.strictEqual(await pendingCount(), 1);
    } finally {
      w.showInformationMessage = origInfo;
    }
    (await testApi()).overview.post({ type: 'accept', folderKey: folderKey(), relPath: 'a.txt' });
    await waitFor(async () => (await pendingCount()) === 0);
  });

  test('Keep File on the page keeps the file without opening any editor', async () => {
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await simulateClaude({ modify: 'a.txt', create: 'new.txt' });
    await waitFor(async () => overviewTabs().length === 1 && (await pendingCount()) === 2);
    await waitFor(() => vscode.window.visibleTextEditors.length === 0);
    (await testApi()).overview.post({ type: 'accept', folderKey: folderKey(), relPath: 'a.txt' });
    await waitFor(async () => (await pendingCount()) === 1);
    await new Promise((r) => setTimeout(r, 500)); // the old jump-to-next opened new.txt here
    assert.deepStrictEqual(vscode.window.visibleTextEditors.map((e) => e.document.uri.fsPath), []);
    assert.strictEqual(overviewTabs().length, 1);
  });

  test('Keep File after Open in Editor: the diff tab closes, the plain file is not opened', async () => {
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await simulateClaude({ modify: 'a.txt', create: 'new.txt' });
    await waitFor(async () => overviewTabs().length === 1 && (await pendingCount()) === 2);
    const api = await testApi();
    const aPath = path.join(wsDir(), 'a.txt');
    const isA = (t: vscode.Tab) => t.input instanceof vscode.TabInputTextDiff && t.input.modified.fsPath === aPath;
    const allTabs = () => vscode.window.tabGroups.all.flatMap((g) => g.tabs);
    api.overview.post({ type: 'open', folderKey: folderKey(), relPath: 'a.txt' });
    // Fully open: on a busy PC the tab is there before its editor, which would then come to the front again later.
    await waitFor(() => allTabs().some((t) => isA(t) && t.isActive && t.group.isActive) && vscode.window.activeTextEditor?.document.uri.fsPath === aPath);
    await new Promise((r) => setTimeout(r, 300));
    await vscode.commands.executeCommand('claudeReview.openOverview'); // back to the page; a.txt's diff stays the group's last text tab
    await waitFor(() => vscode.window.tabGroups.activeTabGroup.activeTab?.label === 'Claude Reviewer');
    api.overview.post({ type: 'accept', folderKey: folderKey(), relPath: 'a.txt' });
    await waitFor(async () => (await pendingCount()) === 1);
    await waitFor(() => !allTabs().some(isA)); // its review diff is closed
    await new Promise((r) => setTimeout(r, 500));
    const opened = allTabs().filter((t) => t.input instanceof vscode.TabInputText && t.input.uri.fsPath === aPath);
    assert.strictEqual(opened.length, 0, 'a.txt must not be reopened as a plain editor');
    assert.strictEqual(vscode.window.tabGroups.activeTabGroup.activeTab?.label, 'Claude Reviewer');
  });

  test('Keep File on a binary file stays put: binaries are grouped away and are not stops', async () => {
    const ws = wsDir();
    const bins = ['bin1.bin', 'bin2.bin'];
    const api = await testApi();
    try {
      for (const b of bins) fs.writeFileSync(path.join(ws, b), Buffer.from([0, 1, 2, 3]));
      await writeState(storage(), true);
      await waitFor(() => [...api.stores.values()].every((s: any) => s.running));
      try {
        for (const b of bins) await captureBaseline(ws, b, process.env);
        await captureBaseline(ws, 'zz.txt', process.env);
        for (const b of bins) fs.writeFileSync(path.join(ws, b), Buffer.from([0, 9, 9, 9]));
        fs.writeFileSync(path.join(ws, 'zz.txt'), 'brand new\n');
      } finally {
        await writeState(storage(), false);
      }
      await waitFor(async () => overviewTabs().length === 1 && (await pendingCount()) === 3);
      await waitFor(() => (api.overview.html() ?? '').includes('bin2.bin') && (api.overview.html() ?? '').includes('brand new'));
      await new Promise((r) => setTimeout(r, 500)); // the page has rendered the final content
      const panel = api.overview.panel;
      assert.match(api.overview.html() ?? '', /Binary files \(2\)/);
      panel.lastStop = undefined;
      panel.press('accept', 'bin1.bin');
      await waitFor(async () => (await pendingCount()) === 2);
      await waitFor(() => /Binary files \(1\)/.test(api.overview.html() ?? ''));
      await new Promise((r) => setTimeout(r, 300));
      assert.strictEqual(panel.lastStop, undefined, 'a binary row is not a stop: the page does not jump');
      panel.press('accept', 'bin2.bin');
      await waitFor(async () => (await pendingCount()) === 1);
      assert.strictEqual(panel.lastStop, undefined);
    } finally {
      for (const b of [...bins, 'zz.txt']) await retryTransient(async () => fs.rmSync(path.join(ws, b), { force: true }));
    }
  });

  test('buttons do nothing while running', async () => {
    await simulateClaude({ modify: 'a.txt' });
    await waitFor(() => overviewTabs().length === 1);
    await writeState(storage(), true);
    const api = await testApi();
    await waitFor(() => [...api.stores.values()].every((s: any) => s.running));
    const origErr = w.showErrorMessage;
    const errors: string[] = [];
    w.showErrorMessage = async (m: string) => {
      errors.push(m);
      return undefined;
    };
    try {
      api.overview.post({ type: 'accept', folderKey: folderKey(), relPath: 'a.txt' });
      await waitFor(() => errors.length === 1);
    } finally {
      w.showErrorMessage = origErr;
      await writeState(storage(), false);
    }
    assert.strictEqual(await pendingCount(), 1);
    assert.strictEqual(read('a.txt'), 'changed by claude\n');
  });

  test('closes after last file resolved', async () => {
    await simulateClaude({ modify: 'a.txt' });
    await waitFor(() => overviewTabs().length === 1);
    await vscode.commands.executeCommand('claudeReview.acceptAll');
    await waitFor(() => overviewTabs().length === 0, 6000);
    assert.ok(!(await testApi()).overview.panel.isOpen);
  });

  test('dispose during pending refresh throws nothing', async () => {
    await simulateClaude({ modify: 'a.txt' });
    await waitFor(() => overviewTabs().length === 1);
    const api = await testApi();
    for (const s of api.stores.values()) void s.refresh();
    await closeOverview();
    for (const s of api.stores.values()) await s.refresh();
    assert.ok(!api.overview.panel.isOpen);
  });

  test('messages with prototype-ish types are ignored', async () => {
    await simulateClaude({ modify: 'a.txt' });
    await waitFor(() => overviewTabs().length === 1);
    const orig = vscode.commands.executeCommand;
    let calls = 0;
    (vscode.commands as any).executeCommand = (...a: unknown[]) => {
      if (String(a[0]).startsWith('claudeReview.')) calls++;
      return (orig as any)(...a);
    };
    const rejections: unknown[] = [];
    const onRej = (e: unknown) => rejections.push(e);
    process.on('unhandledRejection', onRej);
    try {
      const { overview } = await testApi();
      for (const type of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
        overview.post({ type, folderKey: folderKey(), relPath: 'a.txt' });
      }
      await new Promise((r) => setTimeout(r, 300));
    } finally {
      process.off('unhandledRejection', onRej);
      (vscode.commands as any).executeCommand = orig;
    }
    assert.strictEqual(calls, 0);
    assert.deepStrictEqual(rejections, []);
    assert.strictEqual(await pendingCount(), 1);
  });

  test('auto-open keeps focus where it was; the command takes focus', async () => {
    // The API cannot tell which of two editors in one group has keyboard focus, so assert the
    // preserveFocus option the panel is created with (visible tab, focus left alone).
    const doc = await vscode.workspace.openTextDocument(path.join(wsDir(), 'a.txt'));
    await vscode.window.showTextDocument(doc, vscode.ViewColumn.One);
    const w2 = vscode.window as any;
    const orig = w2.createWebviewPanel;
    const seen: boolean[] = [];
    w2.createWebviewPanel = (type: string, title: string, show: any, opts: any) => {
      seen.push(!!show.preserveFocus);
      return orig.call(vscode.window, type, title, show, opts);
    };
    try {
      await simulateClaude({ modify: 'a.txt' });
      await waitFor(() => overviewTabs().length === 1);
      assert.deepStrictEqual(seen, [true]);
      assert.strictEqual(vscode.window.tabGroups.all.length, 1, 'same group, no split');
      await closeOverview();
      await vscode.commands.executeCommand('claudeReview.openOverview');
      await waitFor(() => overviewTabs().length === 1);
      assert.deepStrictEqual(seen, [true, false]);
    } finally {
      w2.createWebviewPanel = orig;
    }
  });
});
