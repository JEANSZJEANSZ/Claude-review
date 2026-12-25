import * as assert from 'assert';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { captureBaseline } from '../../src/hook/capture';
import { writeState } from '../../src/hook/state';
import { readRootMarker, storageDirFor } from '../../src/shared/paths';
import { runCleanUp, setCleanUpForTests } from '../../src/ui/storageCommands';
import { formatRow, type StorageEntry } from '../../src/store/storageAdmin';
import { retryTransient } from '../../src/shared/retry';

const LAST_PRUNE_KEY = 'claudeReview.lastPruneAt';
const DAY = 86_400_000;
const real = (p: string) => fs.realpathSync(p).toLowerCase();

async function testApi(): Promise<any> {
  const ext = vscode.extensions.getExtension('JEANSZJEANSZ.claude-reviewer')!;
  return (await ext.activate())._test;
}

function mkStorage(home: string, id: string, ageDays: number, baselines: number): string {
  const dir = path.join(home, id);
  fs.mkdirSync(path.join(dir, 'baselines'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ running: false, updatedAt: '' }));
  const at = Date.now() - ageDays * DAY;
  fs.writeFileSync(path.join(dir, 'last-used.json'), JSON.stringify({ at }));
  // lastUsed is the newer of `at` and state.json's mtime, so backdate state.json too (as a real idle folder would be).
  fs.utimesSync(path.join(dir, 'state.json'), new Date(at), new Date(at));
  for (let i = 0; i < baselines; i++) fs.writeFileSync(path.join(dir, 'baselines', `b${i}.json`), '{}');
  return dir;
}

suite('storage auto-prune', () => {
  let home = '';
  const made: string[] = [];

  suiteSetup(() => {
    const h = process.env.CLAUDE_REVIEW_HOME;
    assert.ok(h && real(h).startsWith(real(os.tmpdir())), 'CLAUDE_REVIEW_HOME must be a temp dir');
    home = h;
  });

  teardown(() => {
    for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  test('prunes an old idle folder, keeps an old one with a pending copy, updates the last-run time', async () => {
    const t = await testApi();
    const old = mkStorage(home, 'e0e0e0e0e0e0e0e0', 90, 0);
    const pending = mkStorage(home, 'e1e1e1e1e1e1e1e1', 90, 1);
    const fresh = mkStorage(home, 'e2e2e2e2e2e2e2e2', 1, 0);
    made.push(old, pending, fresh);
    await t.storage.memento.update(LAST_PRUNE_KEY, Date.now() - 2 * DAY);
    const before = Date.now();
    await t.storage.runPrune();
    assert.ok(!fs.existsSync(old), 'old idle folder is deleted');
    assert.ok(fs.existsSync(path.join(pending, 'baselines', 'b0.json')), 'pending folder stays');
    assert.ok(fs.existsSync(fresh), 'recent folder stays');
    assert.ok(t.storage.memento.get(LAST_PRUNE_KEY) >= before, 'last prune time is stored');
  });
});

const MSG_RUNNING = 'Claude is running in this folder; try again when it stops.';

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 8000): Promise<void> {
  const end = Date.now() + timeoutMs * (process.env.CI ? 3 : 1);
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > end) throw new Error('waitFor: timed out');
    await new Promise((r) => setTimeout(r, 50));
  }
}

suite('storage Disable', function () {
  // freshClaudeDir alone may wait 15 seconds for Windows to let go of a deleted folder.
  this.timeout(60_000);
  const w = vscode.window as any;
  const realInfo = w.showInformationMessage;
  const realWarn = w.showWarningMessage;
  const realErr = w.showErrorMessage;
  let infos: string[] = [];
  let errors: string[] = [];
  const wsDir = () => vscode.workspace.workspaceFolders![0].uri.fsPath;
  const storage = () => storageDirFor(wsDir(), process.env);
  const settings = () => path.join(wsDir(), '.claude', 'settings.local.json');
  const hooksOn = () => fs.existsSync(settings()) && fs.readFileSync(settings(), 'utf8').includes('--claude-review');
  const baselineCount = () => {
    const d = path.join(storage(), 'baselines');
    return fs.existsSync(d) ? fs.readdirSync(d).filter((f) => f.endsWith('.json')).length : 0;
  };

  async function clean(): Promise<void> {
    const dir = storage();
    await retryTransient(async () => fs.rmSync(path.join(dir, 'snapshot.lock'), { force: true }));
    await retryTransient(async () => fs.rmSync(path.dirname(settings()), { recursive: true, force: true }));
    const baselines = path.join(dir, 'baselines');
    for (const n of fs.existsSync(baselines) ? fs.readdirSync(baselines) : []) {
      await retryTransient(async () => fs.rmSync(path.join(baselines, n), { force: true }));
    }
    await writeState(dir, false);
  }

  /**
   * Make sure `.claude` can be created again before Enable. On Windows the watcher of a just-deleted folder can
   * hold it (EPERM on create). Same approach as install.test.ts freshClaudeDir; leaves `.claude` absent again.
   */
  async function freshClaudeDir(): Promise<void> {
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    const dir = path.dirname(settings());
    await retryTransient(async () => fs.rmSync(dir, { recursive: true, force: true }), 10, 50);
    const end = Date.now() + 15000;
    for (;;) {
      try {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(settings(), '');
        fs.rmSync(settings());
        fs.rmdirSync(dir);
        return;
      } catch (e) {
        if (Date.now() > end) throw e;
        await new Promise((r) => setTimeout(r, 50));
      }
    }
  }

  /** Enable hooks (stubbing the confirm) and leave `n` pending files. */
  async function setUp(n: number): Promise<void> {
    const real = (p: string) => fs.realpathSync(p).toLowerCase();
    assert.ok(real(wsDir()).startsWith(real(os.tmpdir())), 'workspace must be under tmpdir');
    assert.ok(process.env.CLAUDE_REVIEW_HOME && real(process.env.CLAUDE_REVIEW_HOME).startsWith(real(os.tmpdir())), 'CLAUDE_REVIEW_HOME must be a temp dir');
    // Record what Enable shows, so a failed Enable says why in the assertion below.
    const enableMsgs: string[] = [];
    w.showInformationMessage = async (m: string, opts: any) => {
      enableMsgs.push(`info: ${m}`);
      return opts && opts.modal ? 'Write' : undefined;
    };
    w.showWarningMessage = async (m: string) => void enableMsgs.push(`warning: ${m}`);
    w.showErrorMessage = async (m: string) => void enableMsgs.push(`error: ${m}`);
    await freshClaudeDir();
    await vscode.commands.executeCommand('claudeReview.enable'); // resolves only after Enable has written (or failed)
    const onDisk = fs.existsSync(settings()) ? fs.readFileSync(settings(), 'utf8') : '<no file>';
    assert.ok(hooksOn(), `hooks are on. Enable said: ${enableMsgs.join(' | ') || '(nothing)'}. settings: ${onDisk}`);
    w.showWarningMessage = realWarn; // the Enable capture must not swallow warnings from the test body
    for (let i = 0; i < n; i++) {
      const rel = `d${i}.txt`;
      fs.writeFileSync(path.join(wsDir(), rel), 'before\n');
      await captureBaseline(wsDir(), rel, process.env);
      fs.writeFileSync(path.join(wsDir(), rel), 'after\n');
    }
    assert.strictEqual(baselineCount(), n);
    infos = [];
    errors = [];
    w.showInformationMessage = async (m: string) => void infos.push(m);
    w.showErrorMessage = async (m: string) => void errors.push(m);
  }

  setup(async () => {
    (await testApi()).storage.setDisablePrompt(undefined);
    await clean();
  });

  teardown(async () => {
    w.showInformationMessage = realInfo;
    w.showWarningMessage = realWarn;
    w.showErrorMessage = realErr;
    (await testApi()).storage.setDisablePrompt(undefined);
    for (let i = 0; i < 3; i++) fs.rmSync(path.join(wsDir(), `d${i}.txt`), { force: true });
    await clean();
  });

  test('Delete: hooks removed, storage gone, modal text exact, the store works again', async () => {
    const t = await testApi();
    await setUp(2);
    let text = '';
    w.showWarningMessage = async (m: string) => {
      text = m;
      return 'Delete';
    };
    await vscode.commands.executeCommand('claudeReview.disable');
    assert.strictEqual(text, "Disable and delete 2 pending changes' Undo data?");
    assert.ok(!hooksOn(), 'hooks removed');
    assert.strictEqual(baselineCount(), 0, 'copies gone');
    // The store was re-armed: marker and config are back, and a new baseline shows up.
    await waitFor(() => readRootMarker(storage()).owners[String(process.pid)] !== undefined);
    assert.ok(fs.existsSync(path.join(storage(), 'config.json')), 'config.json rewritten');
    assert.ok(!fs.existsSync(path.join(storage(), 'state.json')), 'no state.json written back into the re-armed folder');
    assert.deepStrictEqual(fs.readdirSync(path.dirname(storage())).filter((n) => /\.delet(ing|ed)-/.test(n)), [], 'no folder left aside');
    fs.writeFileSync(path.join(wsDir(), 'd0.txt'), 'before\n');
    await captureBaseline(wsDir(), 'd0.txt', process.env);
    fs.writeFileSync(path.join(wsDir(), 'd0.txt'), 'after\n');
    await waitFor(() => [...t.stores.values()].some((s: any) => s.files.some((f: any) => f.relPath === 'd0.txt')));
    for (const s of t.stores.values()) assert.ok(!s.files.some((f: any) => f.relPath === 'd1.txt'), 'no ghost change');
  });

  test('Claude starts while the modal is open: hooks AND data stay, and the user is told Claude is running', async () => {
    await setUp(2);
    const warnings: string[] = [];
    w.showWarningMessage = async (m: string) => void warnings.push(m);
    // The prompt flips `running` after planDisable looked, then answers Delete.
    (await testApi()).storage.setDisablePrompt(async () => {
      await writeState(storage(), true);
      return 'Delete';
    });
    await vscode.commands.executeCommand('claudeReview.disable');
    assert.ok(hooksOn(), 'hooks stay: the running turn still needs its Stop hook');
    assert.strictEqual(baselineCount(), 2, 'baselines remain');
    assert.deepStrictEqual(warnings, [
      `Claude Reviewer: not disabled in ${vscode.workspace.workspaceFolders![0].name} (Claude is running). Try again when Claude has finished.`,
    ]);
  });

  test('Keep data: hooks removed, baselines intact', async () => {
    await setUp(2);
    const asked: number[] = [];
    (await testApi()).storage.setDisablePrompt(async (n: number) => (asked.push(n), 'Keep data'));
    await vscode.commands.executeCommand('claudeReview.disable');
    assert.deepStrictEqual(asked, [2]);
    assert.ok(!hooksOn());
    assert.strictEqual(baselineCount(), 2);
  });

  for (const [name, answer] of [['Cancel', 'Cancel'], ['dismissed', undefined]] as const) {
    test(`${name}: nothing changes, no error toast`, async () => {
      await setUp(2);
      (await testApi()).storage.setDisablePrompt(async () => answer);
      await vscode.commands.executeCommand('claudeReview.disable');
      assert.ok(hooksOn(), 'hooks still on');
      assert.strictEqual(baselineCount(), 2);
      assert.deepStrictEqual(errors, []);
      assert.deepStrictEqual(infos, []);
    });
  }

  test('nothing pending: no prompt, hooks removed, storage deleted', async () => {
    await setUp(0);
    (await testApi()).storage.setDisablePrompt(async () => {
      throw new Error('must not ask');
    });
    await vscode.commands.executeCommand('claudeReview.disable');
    assert.ok(!hooksOn());
    assert.strictEqual(baselineCount(), 0);
    assert.ok(infos.some((m) => m.startsWith('Claude Reviewer disabled in')), infos.join('|'));
  });

  test('running: no prompt, exact message, hooks and storage untouched', async () => {
    await setUp(2);
    await writeState(storage(), true);
    (await testApi()).storage.setDisablePrompt(async () => {
      throw new Error('must not ask');
    });
    await vscode.commands.executeCommand('claudeReview.disable');
    assert.deepStrictEqual(infos, [MSG_RUNNING]);
    assert.ok(hooksOn(), 'hooks still on');
    assert.strictEqual(baselineCount(), 2);
  });

  test('lock held: same refusal', async () => {
    await setUp(2);
    fs.writeFileSync(path.join(storage(), 'snapshot.lock'), String(process.pid));
    (await testApi()).storage.setDisablePrompt(async () => {
      throw new Error('must not ask');
    });
    await vscode.commands.executeCommand('claudeReview.disable');
    assert.deepStrictEqual(infos, [MSG_RUNNING]);
    assert.ok(hooksOn());
    assert.strictEqual(baselineCount(), 2);
  });

  test('two folders, one pending one idle: one prompt, each gets its own outcome', async () => {
    const t = await testApi();
    const mk = (n: number) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-dis-'));
      const sd = storageDirFor(dir, process.env);
      fs.mkdirSync(path.join(sd, 'baselines'), { recursive: true });
      for (let i = 0; i < n; i++) fs.writeFileSync(path.join(sd, 'baselines', `b${i}.json`), '{}');
      return { uri: vscode.Uri.file(dir), name: path.basename(dir), index: 0 } as vscode.WorkspaceFolder;
    };
    const busy = mk(3);
    const idle = mk(0);
    const asked: number[] = [];
    t.storage.setDisablePrompt(async (n: number) => (asked.push(n), 'Keep data'));
    try {
      const r = await t.storage.confirmDisable([busy, idle]);
      assert.deepStrictEqual(asked, [3]);
      assert.deepStrictEqual(r.proceed.map((f: any) => f.name), [busy.name, idle.name]);
      assert.deepStrictEqual(r.deleteFor.map((f: any) => f.name), [idle.name]);
      assert.deepStrictEqual(r.confirmed, [], 'nobody agreed to delete copies');
    } finally {
      for (const f of [busy, idle]) {
        fs.rmSync(f.uri.fsPath, { recursive: true, force: true });
        fs.rmSync(storageDirFor(f.uri.fsPath, process.env), { recursive: true, force: true });
      }
    }
  });
});

const pendingFiles = (dir: string) => (fs.existsSync(path.join(dir, 'baselines')) ? fs.readdirSync(path.join(dir, 'baselines')).filter((f) => f.endsWith('.json')).length : 0);

suite('storage Clean Up', () => {
  const w = vscode.window as any;
  const realInfo = w.showInformationMessage;
  const realWarn = w.showWarningMessage;
  const realErr = w.showErrorMessage;
  let infos: string[] = [];
  let warns: string[] = [];
  let modals: string[] = [];
  const made: string[] = [];
  let home = '';
  let seq = 0;

  function mk(opts: { baselines?: number; running?: boolean; open?: boolean; project?: string; bytes?: number } = {}): string {
    const id = (0xc0de0000 + ++seq).toString(16).padStart(16, 'c');
    const dir = path.join(home, id);
    fs.mkdirSync(path.join(dir, 'baselines'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ running: opts.running === true, updatedAt: '' }));
    fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({ projectDir: opts.project ?? path.join(home, 'no-such-project-' + seq) }));
    if (opts.bytes) fs.writeFileSync(path.join(dir, 'blob.bin'), Buffer.alloc(opts.bytes));
    for (let i = 0; i < (opts.baselines ?? 0); i++) fs.writeFileSync(path.join(dir, 'baselines', `b${i}.json`), '{}');
    if (opts.open) fs.writeFileSync(path.join(dir, 'root.json'), JSON.stringify({ projectDir: opts.project ?? 'x:/p', owners: { [process.pid]: [] } }));
    made.push(dir);
    return dir;
  }

  suiteSetup(() => {
    const h = process.env.CLAUDE_REVIEW_HOME;
    assert.ok(h && real(h).startsWith(real(os.tmpdir())), 'CLAUDE_REVIEW_HOME must be a temp dir');
    home = h;
  });

  setup(() => {
    infos = [];
    warns = [];
    modals = [];
    w.showInformationMessage = async (m: string) => void infos.push(m);
    w.showWarningMessage = async (m: string, o?: any) => void (o && o.modal ? modals.push(m) : warns.push(m));
    w.showErrorMessage = async (m: string) => void warns.push(m);
  });

  teardown(async () => {
    w.showInformationMessage = realInfo;
    w.showWarningMessage = realWarn;
    w.showErrorMessage = realErr;
    (await testApi()).storage.setCleanUp(undefined);
    setCleanUpForTests(undefined);
    for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  const decide = async (fn: (rows: StorageEntry[]) => any) => (await testApi()).storage.setCleanUp(async (rows: StorageEntry[]) => fn(rows));

  test('rows: one per storage folder with path, size, last used, pending and missing; commit-msg is not listed', async () => {
    fs.mkdirSync(path.join(home, 'commit-msg'), { recursive: true });
    made.push(path.join(home, 'commit-msg'));
    const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-clean-proj-'));
    made.push(proj);
    const a = mk({ baselines: 2, bytes: 3 * 1048576, project: proj });
    const b = mk();
    let seen: StorageEntry[] = [];
    await decide((rows) => ((seen = rows), undefined));
    await vscode.commands.executeCommand('claudeReview.cleanUpStorage');
    assert.ok(!seen.some((r) => path.basename(r.dir) === 'commit-msg'));
    const ra = seen.find((r) => r.dir === a)!;
    const rb = seen.find((r) => r.dir === b)!;
    const fa = formatRow(ra, Date.now());
    assert.strictEqual(fa.label, proj);
    assert.ok(/^3\.\d MB · last used today · 2 pending$/.test(fa.description), fa.description);
    const fb = formatRow(rb, Date.now());
    assert.ok(fb.description.includes('missing'), fb.description);
    assert.ok(fb.detail.includes('not mounted'), fb.detail);
    assert.ok(!fb.description.includes('pending'));
  });

  test('pick two idle folders and Delete: both deleted, summary shown, nothing asked', async () => {
    const a = mk({ bytes: 1048576 });
    const b = mk();
    await decide(() => ({ action: 'Delete', picks: [a, b] }));
    await vscode.commands.executeCommand('claudeReview.cleanUpStorage');
    assert.ok(!fs.existsSync(a) && !fs.existsSync(b));
    assert.deepStrictEqual(modals, []);
    assert.ok(infos.some((m) => /^Deleted 2 folders \(1\.\d MB\)$/.test(m)), infos.join('|'));
  });

  test('pending folder: asks again; declined deletes nothing, accepted deletes', async () => {
    const a = mk({ baselines: 2 });
    await decide(() => ({ action: 'Delete', picks: [a] }));
    w.showWarningMessage = async (m: string, o?: any) => (modals.push(m), undefined); // dismissed
    await vscode.commands.executeCommand('claudeReview.cleanUpStorage');
    assert.strictEqual(modals.length, 1);
    assert.ok(modals[0].includes('2 pending changes'), modals[0]);
    assert.ok(fs.existsSync(path.join(a, 'baselines', 'b0.json')), 'kept');
    w.showWarningMessage = async (m: string) => (modals.push(m), 'Delete');
    await vscode.commands.executeCommand('claudeReview.cleanUpStorage');
    assert.ok(!fs.existsSync(a), 'deleted after the second answer');
  });

  test('open folder (live window): asks again like pending', async () => {
    const a = mk({ open: true });
    await decide(() => ({ action: 'Delete', picks: [a] }));
    w.showWarningMessage = async (m: string) => (modals.push(m), undefined);
    await vscode.commands.executeCommand('claudeReview.cleanUpStorage');
    assert.strictEqual(modals.length, 1);
    assert.ok(modals[0].includes('open in a window'), modals[0]);
    assert.ok(fs.existsSync(a));
    w.showWarningMessage = async (m: string) => (modals.push(m), 'Delete');
    await vscode.commands.executeCommand('claudeReview.cleanUpStorage');
    assert.ok(!fs.existsSync(a));
  });

  test('confirmPending from the seam skips the second modal', async () => {
    const a = mk({ baselines: 1 });
    await decide(() => ({ action: 'Delete', picks: [a], confirmPending: true }));
    await vscode.commands.executeCommand('claudeReview.cleanUpStorage');
    assert.deepStrictEqual(modals, []);
    assert.ok(!fs.existsSync(a));
  });

  test('running folder is skipped by name with the exact message; the others still go', async () => {
    const busy = mk({ running: true, project: path.join(home, 'busy-proj') });
    const idle = mk();
    await decide(() => ({ action: 'Delete', picks: [busy, idle] }));
    await vscode.commands.executeCommand('claudeReview.cleanUpStorage');
    assert.ok(fs.existsSync(busy), 'running folder kept');
    assert.ok(!fs.existsSync(idle));
    assert.ok(warns.some((m) => m.includes('busy-proj') && m.includes(MSG_RUNNING)), warns.join('|'));
    assert.ok(infos.some((m) => m.startsWith('Deleted 1 folder (')), infos.join('|'));
  });

  test('a locked folder is refused, never forced', async () => {
    const a = mk();
    fs.writeFileSync(path.join(a, 'snapshot.lock'), String(process.pid));
    await decide(() => ({ action: 'Delete', picks: [a] }));
    await vscode.commands.executeCommand('claudeReview.cleanUpStorage');
    assert.ok(fs.existsSync(a));
    assert.ok(warns.some((m) => m.includes(MSG_RUNNING)), warns.join('|'));
  });

  test('deleting the folder open in this window resets its store, writes config.json, leaves no ghost change', async () => {
    const t = await testApi();
    const ws = vscode.workspace.workspaceFolders![0].uri.fsPath;
    assert.ok(real(ws).startsWith(real(os.tmpdir())), 'workspace must be under tmpdir');
    const dir = storageDirFor(ws, process.env);
    try {
      fs.writeFileSync(path.join(ws, 'cu0.txt'), 'before\n');
      await captureBaseline(ws, 'cu0.txt', process.env);
      fs.writeFileSync(path.join(ws, 'cu0.txt'), 'after\n');
      await waitFor(() => [...t.stores.values()].some((s: any) => s.files.some((f: any) => f.relPath === 'cu0.txt')));
      fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({ projectDir: ws }));
      await decide(() => ({ action: 'Delete', picks: [dir], confirmPending: true })); // pending and open here
      await vscode.commands.executeCommand('claudeReview.cleanUpStorage');
      await waitFor(() => readRootMarker(dir).owners[String(process.pid)] !== undefined);
      assert.ok(fs.existsSync(path.join(dir, 'config.json')), 'config.json rewritten');
      assert.ok(!fs.existsSync(path.join(dir, 'baselines', 'cu0.txt.json')) && pendingFiles(dir) === 0, 'baselines gone');
      for (const s of t.stores.values()) assert.ok(!s.files.some((f: any) => f.relPath === 'cu0.txt'), 'no ghost change');
    } finally {
      fs.rmSync(path.join(ws, 'cu0.txt'), { force: true });
      await retryTransient(async () => fs.rmSync(path.join(dir, 'snapshot.lock'), { force: true }));
      await writeState(dir, false);
    }
  });

  test('onDeleted (config rewrite) runs only for a folder with a live store', async () => {
    // A throwaway project and a fake store set: the real workspace's storage and store are never touched.
    const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-clean-ws-'));
    made.push(proj);
    const folder = { uri: vscode.Uri.file(proj), name: path.basename(proj), index: 0 } as vscode.WorkspaceFolder;
    const dir = storageDirFor(proj, process.env);
    for (const live of [false, true]) {
      fs.mkdirSync(path.join(dir, 'baselines'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ running: false, updatedAt: '' }));
      made.push(dir);
      setCleanUpForTests(async () => ({ action: 'Delete', picks: [dir] })); // this test's own module copy runs the flow
      const called: string[] = [];
      let resets = 0;
      const fake = { storeFor: () => (live ? {} : undefined), resetFolder: () => void resets++ } as any;
      await runCleanUp(fake, { appendLine() {} } as any, (f) => void called.push(f.name), [folder]);
      assert.strictEqual(called.length, live ? 1 : 0, `live=${live}`);
      assert.strictEqual(resets, 1);
      assert.ok(!fs.existsSync(path.join(dir, 'state.json')), 'deleted');
    }
  });

  test('Compact refuses a crashed run (state still holds a snapshot) by name', async () => {
    const a = mk({ project: path.join(home, 'crashed-proj') });
    fs.writeFileSync(path.join(a, 'state.json'), JSON.stringify({ running: false, updatedAt: '', snapshot: 'a'.repeat(40) }));
    execFileSync('git', ['init', '--bare', '-q', path.join(a, 'shadow.git')]);
    await decide(() => ({ action: 'Compact', picks: [a] }));
    await vscode.commands.executeCommand('claudeReview.cleanUpStorage');
    assert.ok(warns.some((m) => m.includes('crashed-proj') && m.includes('not compacted')), warns.join('|'));
  });

  test('Compact names a failed gc and does not report success', async () => {
    const a = mk({ project: path.join(home, 'badrepo-proj') });
    fs.mkdirSync(path.join(a, 'shadow.git')); // a directory that is not a git repo: gc fails
    await decide(() => ({ action: 'Compact', picks: [a] }));
    await vscode.commands.executeCommand('claudeReview.cleanUpStorage');
    assert.ok(warns.some((m) => m.includes('badrepo-proj') && m.includes('shadow.git was not compacted')), warns.join('|'));
    assert.ok(infos.includes('Compacted 0 repos'), infos.join('|'));
  });

  test('Compact runs on the picked folder and reports the repo count', async () => {
    const a = mk();
    execFileSync('git', ['init', '--bare', '-q', path.join(a, 'shadow.git')]);
    await decide(() => ({ action: 'Compact', picks: [a] }));
    await vscode.commands.executeCommand('claudeReview.cleanUpStorage');
    assert.ok(infos.includes('Compacted 1 repo'), infos.join('|'));
    assert.ok(fs.existsSync(a), 'compact never deletes');
  });

  test('Compact refuses a running folder by name', async () => {
    const a = mk({ running: true, project: path.join(home, 'busy-compact') });
    await decide(() => ({ action: 'Compact', picks: [a] }));
    await vscode.commands.executeCommand('claudeReview.cleanUpStorage');
    assert.ok(warns.some((m) => m.includes('busy-compact') && m.includes(MSG_RUNNING)), warns.join('|'));
    assert.ok(infos.includes('Compacted 0 repos'), infos.join('|'));
  });

  test('the command is declared in package.json', async () => {
    const ext = vscode.extensions.getExtension('JEANSZJEANSZ.claude-reviewer')!;
    const cmds = ext.packageJSON.contributes.commands as { command: string; title: string }[];
    assert.ok(cmds.some((c) => c.command === 'claudeReview.cleanUpStorage' && c.title === 'Claude Reviewer: Clean Up Storage'));
    assert.ok((await vscode.commands.getCommands(true)).includes('claudeReview.cleanUpStorage'));
    assert.ok(cmds.some((c) => c.command === 'claudeReview.removeAllHooks' && c.title === 'Claude Reviewer: Remove Hooks From All Folders'));
    assert.ok((await vscode.commands.getCommands(true)).includes('claudeReview.removeAllHooks'));
  });
});
