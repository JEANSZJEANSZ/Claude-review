import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { mergeHooks, parseSettings } from '../../src/install/settings';
import { normPath, readCreated, readText, registerProject, settingsFilePath, updateCreated, writeSettings } from '../../src/install/settingsFile';
import { storageDirFor } from '../../src/shared/paths';
import { runRemoveAllHooks, setPlanCheckForTests, setRemoveAllConfirmForTests } from '../../src/ui/storageCommands';
import { planDisable } from '../../src/store/storageAdmin';
import { writeState } from '../../src/hook/state';

type Answer = 'Remove' | 'Cancel' | undefined;

const real = (p: string) => fs.realpathSync(p).toLowerCase();
const USER_HOOK = { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo user-own-hook' }] }] } };

async function waitFor(predicate: () => boolean, timeoutMs = 8000): Promise<void> {
  const end = Date.now() + timeoutMs * (process.env.CI ? 3 : 1);
  while (!predicate()) {
    if (Date.now() > end) throw new Error('waitFor: timed out');
    await new Promise((r) => setTimeout(r, 50));
  }
}

suite('Remove Hooks From All Folders', () => {
  let origHome = '';
  let freshRoot = '';
  let hookJs = '';
  let wsFile = '';
  let wsOriginal: string | undefined;
  let answer: Answer = 'Remove';
  const prompts: number[] = [];
  const made: string[] = [];

  suiteSetup(async () => {
    const h = process.env.CLAUDE_REVIEW_HOME;
    assert.ok(h && real(h).startsWith(real(os.tmpdir())), 'CLAUDE_REVIEW_HOME must be a temp dir');
    origHome = h;
    const ws = vscode.workspace.workspaceFolders![0].uri.fsPath;
    assert.ok(real(ws).startsWith(real(os.tmpdir())), 'workspace must be under tmpdir');
    const ext = vscode.extensions.getExtension('JEANSZJEANSZ.claude-reviewer')!;
    await ext.activate();
    hookJs = path.join(ext.extensionPath, 'dist', 'hook.js');
    wsFile = settingsFilePath(ws);
    wsOriginal = readText(wsFile);
  });

  setup(() => {
    // An isolated registry, so only the folders this test registers are known. Storage is read per call.
    freshRoot = fs.mkdtempSync(path.join(origHome, 'remove-all-'));
    process.env.CLAUDE_REVIEW_HOME = freshRoot;
    answer = 'Remove';
    prompts.length = 0;
    setRemoveAllConfirmForTests(async (n: number) => {
      prompts.push(n);
      return answer;
    });
  });

  teardown(async () => {
    setRemoveAllConfirmForTests(undefined);
    process.env.CLAUDE_REVIEW_HOME = origHome;
    // Leave the workspace settings exactly as the suite found them (the fixture has none), so later suites start from the same state.
    if (wsOriginal === undefined) {
      fs.rmSync(wsFile, { force: true });
      try {
        fs.rmdirSync(path.dirname(wsFile)); // only if empty: the fixture had no .claude folder
      } catch {
        // not empty, or already gone
      }
    } else fs.writeFileSync(wsFile, wsOriginal, 'utf8');
    // Windows can hold on to a deleted folder for a moment: try again.
    for (const d of [...made.splice(0), freshRoot]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  /**
   * Run `run` and return every message shown meanwhile. The test imports its own copy of the module, so the
   * modal seam is set on this copy and `runRemoveAllHooks` is called directly (as storage.test.ts does for Clean Up).
   */
  async function capture(run: () => Promise<unknown>): Promise<string[]> {
    const w = vscode.window as any;
    const orig = { info: w.showInformationMessage, warn: w.showWarningMessage, err: w.showErrorMessage };
    const shown: string[] = [];
    const grab = async (m: string) => {
      shown.push(m);
      return undefined;
    };
    w.showInformationMessage = grab;
    w.showWarningMessage = grab;
    w.showErrorMessage = grab;
    try {
      await run();
      return shown;
    } finally {
      w.showInformationMessage = orig.info;
      w.showWarningMessage = orig.warn;
      w.showErrorMessage = orig.err;
    }
  }

  const outChannel = () => vscode.window.createOutputChannel('Claude Reviewer tests');
  const runCommand = (budgetMs?: number): Promise<string[]> =>
    capture(() => (budgetMs === undefined ? runRemoveAllHooks(outChannel()) : runRemoveAllHooks(outChannel(), budgetMs)));

  /** A temp folder with our hooks and the user's own hook, registered as a known project. */
  async function enabledFolder(): Promise<string> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ra-proj-'));
    made.push(dir);
    await writeSettings(settingsFilePath(dir), mergeHooks({ ...USER_HOOK }, hookJs));
    registerProject(dir, freshRoot);
    return dir;
  }

  const hooksOf = (file: string): string => fs.readFileSync(file, 'utf8');

  test('Remove takes our hooks out of every known folder, keeps the user hook and the stored Undo data', async () => {
    // The window's enabled context follows the settings file through the bundled watcher; record its setContext calls.
    const cmds = vscode.commands as any;
    const origExec = cmds.executeCommand;
    const contexts: unknown[] = [];
    cmds.executeCommand = (id: string, ...args: any[]) => {
      if (id === 'setContext' && args[0] === 'claudeReview.enabled') contexts.push(args[1]);
      return origExec.call(vscode.commands, id, ...args);
    };
    try {
      const ws = vscode.workspace.workspaceFolders![0].uri.fsPath;
      await writeSettings(wsFile, mergeHooks(parseSettings(readText(wsFile) ?? ''), hookJs));
      registerProject(ws, freshRoot);
      const other = await enabledFolder();
      const stored = path.join(freshRoot, '0123456789abcdef');
      fs.mkdirSync(stored);
      fs.writeFileSync(path.join(stored, 'state.json'), '{"running":false}');

      // The watcher must have seen the hooks switched on first: a file created and removed too fast reports nothing,
      // and then no later setContext(false) is recorded.
      // On Linux the watcher can miss a file made in the same moment as its folder: write it again until it is seen.
      for (let i = 0; i < 20 && !contexts.includes(true); i++) {
        fs.writeFileSync(wsFile, readText(wsFile)!);
        await waitFor(() => contexts.includes(true), 500).catch(() => undefined);
      }
      assert.ok(contexts.includes(true), 'the window noticed that the hooks are on');

      const shown = await runCommand();

      assert.deepStrictEqual(prompts, [2], 'one modal naming the two folders');
      assert.ok(!hooksOf(wsFile).includes('--claude-review'), 'the open folder has no hook left');
      assert.ok(!hooksOf(settingsFilePath(other)).includes('--claude-review'), 'the other folder has no hook left');
      assert.ok(hooksOf(settingsFilePath(other)).includes('echo user-own-hook'), 'the user hook stays');
      assert.ok(fs.existsSync(path.join(stored, 'state.json')), 'stored Undo data stays');
      assert.ok(shown.some((m) => m.includes('2 folders')), `summary names the count: ${shown.join(' | ')}`);
      await waitFor(() => contexts[contexts.length - 1] === false);
    } finally {
      cmds.executeCommand = origExec;
    }
  });

  test('Cancel changes nothing', async () => {
    await writeSettings(wsFile, mergeHooks(parseSettings(readText(wsFile) ?? ''), hookJs));
    registerProject(vscode.workspace.workspaceFolders![0].uri.fsPath, freshRoot);
    const before = readText(wsFile);
    answer = 'Cancel';

    const shown = await runCommand();

    assert.deepStrictEqual(prompts, [1]);
    assert.strictEqual(readText(wsFile), before, 'settings file untouched');
    assert.deepStrictEqual(shown, [], 'no summary after Cancel');
  });

  test('no folder with our hooks: an information message and no modal', async () => {
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'ra-plain-'));
    made.push(plain);
    fs.mkdirSync(path.join(plain, '.claude'));
    fs.writeFileSync(path.join(plain, '.claude', 'settings.local.json'), '{"permissions":{}}');
    registerProject(plain, freshRoot);

    // Through the registered command, so the wiring is covered too.
    const shown = await capture(async () => void (await vscode.commands.executeCommand('claudeReview.removeAllHooks')));

    assert.deepStrictEqual(prompts, [], 'no modal');
    assert.deepStrictEqual(shown, ['No folders with Claude Reviewer hooks were found.']);
  });

  test('a malformed settings file is named in the summary; the other folders are still cleaned', async () => {
    const good = await enabledFolder();
    const bad = fs.mkdtempSync(path.join(os.tmpdir(), 'ra-bad-'));
    made.push(bad);
    fs.mkdirSync(path.join(bad, '.claude'));
    const badText = '{ "hooks": ';
    fs.writeFileSync(path.join(bad, '.claude', 'settings.local.json'), badText);
    registerProject(bad, freshRoot);

    const shown = await runCommand();

    assert.ok(!hooksOf(settingsFilePath(good)).includes('--claude-review'), 'the good folder is cleaned');
    assert.strictEqual(readText(settingsFilePath(bad)), badText, 'the malformed file is untouched');
    assert.ok(
      shown.some((m) => m.includes(bad)),
      `summary names the failed folder: ${shown.join(' | ')}`,
    );
  });

  test('a settings file Enable created is deleted once it is empty, with its .claude folder and its record', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ra-created-'));
    made.push(dir);
    const file = settingsFilePath(dir);
    await writeSettings(file, mergeHooks({}, hookJs));
    registerProject(dir, freshRoot);
    updateCreated(normPath(file), { dir: true }, freshRoot);

    await runCommand();

    assert.ok(!fs.existsSync(file), 'the created file is deleted');
    assert.ok(!fs.existsSync(path.dirname(file)), 'and its .claude folder');
    assert.strictEqual(readCreated(freshRoot)[normPath(file)], undefined, 'and its record is removed');
  });

  test('a folder where Claude is running is skipped and named; the others are cleaned', async () => {
    const busy = await enabledFolder();
    const idle = await enabledFolder();
    const busyStorage = storageDirFor(busy);
    fs.mkdirSync(busyStorage, { recursive: true });
    await writeState(busyStorage, true);

    const shown = await runCommand();

    assert.deepStrictEqual(prompts, [1], 'only the folder that will be cleaned is counted');
    assert.ok(hooksOf(settingsFilePath(busy)).includes('--claude-review'), 'the running folder keeps its hooks');
    assert.ok(!hooksOf(settingsFilePath(idle)).includes('--claude-review'), 'the idle folder is cleaned');
    assert.ok(
      shown.some((m) => m.includes(busy) && m.includes('Claude is running')),
      `summary names the running folder: ${shown.join(' | ')}`,
    );
  });

  test('a zero time budget leaves every folder alone and the summary says so', async () => {
    const other = await enabledFolder();

    const shown = await runCommand(0);

    assert.deepStrictEqual(prompts, [1]);
    assert.ok(hooksOf(settingsFilePath(other)).includes('--claude-review'), 'the folder not reached keeps its hooks');
    assert.ok(
      shown.some((m) => m.includes('not reached in time')),
      `summary says the folder was not reached: ${shown.join(' | ')}`,
    );
  });

  test('a folder that starts a turn while the modal is open keeps its hooks and is named', async () => {
    const busy = await enabledFolder();
    const idle = await enabledFolder();
    const busyStorage = storageDirFor(busy);
    fs.mkdirSync(busyStorage, { recursive: true });
    // The owner is deciding: Claude starts a turn in `busy` before the answer comes back.
    setRemoveAllConfirmForTests(async (n: number) => {
      prompts.push(n);
      await writeState(busyStorage, true);
      return 'Remove';
    });

    const shown = await runCommand();

    assert.deepStrictEqual(prompts, [2], 'both folders were idle when the question was asked');
    assert.ok(hooksOf(settingsFilePath(busy)).includes('--claude-review'), 'the folder whose turn started keeps its hooks');
    assert.ok(!hooksOf(settingsFilePath(idle)).includes('--claude-review'), 'the idle folder is still cleaned');
    assert.ok(
      shown.some((m) => m.includes(busy) && m.includes('Claude is running')),
      `summary names the folder: ${shown.join(' | ')}`,
    );
  });

  test('a folder whose running check throws is left alone and named (fails closed)', async () => {
    const bad = await enabledFolder();
    const good = await enabledFolder();
    const badStorage = storageDirFor(bad);
    setPlanCheckForTests((dir: string) => {
      if (dir === badStorage) return Promise.reject(new Error('state unreadable'));
      return planDisable(dir);
    });
    try {
      const shown = await runCommand();

      assert.deepStrictEqual(prompts, [1], 'the folder that could not be checked is not counted');
      assert.ok(hooksOf(settingsFilePath(bad)).includes('--claude-review'), 'the folder that could not be checked keeps its hooks');
      assert.ok(!hooksOf(settingsFilePath(good)).includes('--claude-review'), 'the other folder is cleaned');
      assert.ok(
        shown.some((m) => m.includes(bad) && m.includes('state unreadable')),
        `summary names the folder and the reason: ${shown.join(' | ')}`,
      );
    } finally {
      setPlanCheckForTests(undefined);
    }
  });
});
