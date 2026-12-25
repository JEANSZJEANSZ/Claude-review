import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { promises as fsp, existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path, { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

/** Test seam for gc's `spawn`: when set, it replaces the next calls. */
const cp = vi.hoisted(() => ({ spawn: undefined as (() => unknown) | undefined }));
vi.mock('node:child_process', async (original) => {
  const real = await original<typeof import('node:child_process')>();
  return { ...real, spawn: (...a: Parameters<typeof real.spawn>) => (cp.spawn ? cp.spawn() : real.spawn(...a)) };
});

/** The small part of the VS Code API that Disable needs (installer.ts and storageCommands.ts); storageAdmin itself uses none. */
const vs = vi.hoisted(() => ({ folders: [] as unknown[], commands: new Map<string, () => Promise<void>>(), messages: [] as string[], answer: undefined as string | undefined }));
vi.mock('vscode', () => {
  const show = async (m: string) => (vs.messages.push(m), vs.answer);
  const nothing = () => ({ dispose() {} });
  return {
    ProgressLocation: { Notification: 15 },
    window: { withProgress: async (_o: unknown, task: () => Promise<unknown>) => task(), showWarningMessage: show, showInformationMessage: show, showErrorMessage: show, showQuickPick: async (items: unknown) => items },
    workspace: {
      get workspaceFolders() {
        return vs.folders;
      },
      registerTextDocumentContentProvider: nothing,
      onDidChangeWorkspaceFolders: nothing,
    },
    commands: { registerCommand: (id: string, fn: () => Promise<void>) => (vs.commands.set(id, fn), nothing()) },
  };
});

import { writeBaseline } from '../../src/hook/capture';
import { snapshotAll, withSnapshotLock } from '../../src/hook/shadow';
import { registerInstaller } from '../../src/install/installer';
import { mergeHooks } from '../../src/install/settings';
import { copyPath, turnIdOf, turnPath } from '../../src/shared/history';
import { baselinePath, realDir, storageDirFor } from '../../src/shared/paths';
import { retryTransient } from '../../src/shared/retry';
import {
  STORAGE_ID_RE,
  compactStorage,
  deleteStorage,
  formatRow,
  dirSize,
  lastUsed,
  listStorage,
  pendingCount,
  planDisable,
  pruneDue,
  pruneStorage,
} from '../../src/store/storageAdmin';
import { confirmDisableStorage, refusalOf, runCleanUp, setCleanUpForTests, setDisablePromptForTests } from '../../src/ui/storageCommands';

let home: string;
let prevHome: string | undefined;
let n = 0;

function mkStorage(
  opts: { id?: string; running?: boolean; updatedAt?: string; baselines?: number; project?: string; root?: boolean; lastUsedAt?: number } = {},
): string {
  const id = opts.id ?? (++n).toString(16).padStart(16, 'a');
  const dir = join(home, id);
  mkdirSync(join(dir, 'baselines'), { recursive: true });
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ running: opts.running ?? false, updatedAt: opts.updatedAt ?? '' }));
  for (let i = 0; i < (opts.baselines ?? 0); i++) writeFileSync(join(dir, 'baselines', `b${i}.json`), '{}');
  if (opts.project) writeFileSync(join(dir, 'project.json'), JSON.stringify({ projectDir: opts.project }));
  if (opts.root) writeFileSync(join(dir, 'root.json'), JSON.stringify({ projectDir: opts.project ?? 'x:/p', owners: { [process.pid]: [] } }));
  if (opts.lastUsedAt !== undefined) {
    // A folder last used at `at` also has its state.json written then, so both sources agree by default.
    writeFileSync(join(dir, 'last-used.json'), JSON.stringify({ at: opts.lastUsedAt }));
    const t = new Date(opts.lastUsedAt);
    utimesSync(join(dir, 'state.json'), t, t);
  }
  return dir;
}

/** One stored prompt with one copy. */
function addHistory(dir: string, startedAt = 1_766_000_000_000): string {
  const id = turnIdOf(startedAt, 'S');
  const file = copyPath(dir, id, 'a.txt');
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ version: 1, relPath: 'a.txt', existed: true, isBinary: false, encoding: 'utf8', content: 'old', capturedAt: new Date(startedAt).toISOString() }));
  writeFileSync(turnPath(dir, id), JSON.stringify({ version: 1, turnId: id, kind: 'turn', startedAt, prompt: 'p', bytes: 2 * 1048576 }));
  return file;
}
const NO_HISTORY = { turns: 0, restores: 0, bytes: 0 };
const ONE_PROMPT = { turns: 1, restores: 0, bytes: 2 * 1048576 };

beforeEach(async () => {
  home = await fsp.mkdtemp(join(os.tmpdir(), 'cr-sadmin-'));
  prevHome = process.env.CLAUDE_REVIEW_HOME;
  process.env.CLAUDE_REVIEW_HOME = home;
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (prevHome === undefined) delete process.env.CLAUDE_REVIEW_HOME;
  else process.env.CLAUDE_REVIEW_HOME = prevHome;
  await retryTransient(() => fsp.rm(home, { recursive: true, force: true }), 10, 100); // Windows: EBUSY while a child process or watcher still holds a folder
});

describe('listStorage', () => {
  test('ignores commit-msg, plain files and non-16-hex folders; one entry per project folder', async () => {
    mkdirSync(join(home, 'commit-msg'));
    mkdirSync(join(home, 'abc'));
    mkdirSync(join(home, 'ABCDEF0123456789')); // upper case is not a storage id
    writeFileSync(join(home, '0123456789abcdef'), 'a file named like an id');
    const real = mkStorage({ baselines: 2, project: path.join(home, 'no-such-project') });
    writeFileSync(join(real, 'extra.bin'), Buffer.alloc(100));
    const list = await listStorage();
    expect(list).toHaveLength(1);
    const e = list[0];
    expect(e.id).toBe(path.basename(real));
    expect(e.dir).toBe(real);
    expect(e.pending).toBe(2);
    expect(e.projectDir).toBe(path.join(home, 'no-such-project'));
    expect(e.missing).toBe(true);
    expect(e.open).toBe(false);
    expect(e.running).toBe(false);
    let sum = 0;
    for (const f of ['state.json', 'project.json', 'extra.bin', 'baselines/b0.json', 'baselines/b1.json']) sum += (await fsp.stat(join(real, f))).size;
    expect(e.sizeBytes).toBe(sum);
  });

  test('missing is false when the project exists; open only for a live pid', async () => {
    const proj = join(home, 'proj');
    mkdirSync(proj);
    mkStorage({ project: proj, root: true });
    const dead = mkStorage({ project: proj });
    writeFileSync(join(dead, 'root.json'), JSON.stringify({ projectDir: proj, owners: { '2147483646': [] } }));
    const list = await listStorage();
    expect(list.every((e) => e.missing === false)).toBe(true);
    expect(list.filter((e) => e.open)).toHaveLength(1);
  });

  test('projectDir falls back to root.json; running reflects state.json', async () => {
    const d = mkStorage({ running: true, root: true });
    const [e] = await listStorage();
    expect(e.dir).toBe(d);
    expect(e.projectDir).toBe('x:/p');
    expect(e.running).toBe(true);
  });

  test('a missing root gives an empty list', async () => {
    expect(await listStorage(join(home, 'nope'))).toEqual([]);
  });

  test('a 16-hex symlink or junction under the root is not listed', async () => {
    const target = await fsp.mkdtemp(join(os.tmpdir(), 'cr-sadmin-target-'));
    try {
      await fsp.symlink(target, join(home, '1111111111111111'), 'junction');
      expect(await listStorage()).toEqual([]);
    } finally {
      await fsp.rm(target, { recursive: true, force: true });
    }
  });
});

describe('pendingCount, lastUsed, dirSize', () => {
  test('pendingCount counts only baselines/*.json', () => {
    const d = mkStorage({ baselines: 3 });
    writeFileSync(join(d, 'baselines', 'x.tmp'), '');
    expect(pendingCount(d)).toBe(3);
    expect(pendingCount(join(home, 'gone'))).toBe(0);
  });

  const setState = (d: string, ms: number) => fsp.utimes(join(d, 'state.json'), new Date(ms), new Date(ms));
  const T = 1_700_000_000_000;
  const DAY_MS = 86_400_000;

  test('lastUsed is the newer of last-used.json at and state.json mtime', async () => {
    const newerState = mkStorage({ lastUsedAt: 5000 });
    await setState(newerState, T);
    expect(lastUsed(newerState)).toBe(T);
    const newerAt = mkStorage({ lastUsedAt: T + 5000 });
    await setState(newerAt, T);
    expect(lastUsed(newerAt)).toBe(T + 5000);
  });

  test('a stale last-used.json does not hide a newer state.json (also through prune)', async () => {
    const old = mkStorage({ lastUsedAt: T - 90 * DAY_MS });
    await setState(old, Date.now() - DAY_MS);
    const r = await pruneStorage({ pruneDays: 30 });
    expect(r.deleted).toEqual([]);
    expect(existsSync(old)).toBe(true);
  });

  test('a stale last-used.json does not hide a newer state.json', async () => {
    const d = mkStorage({ lastUsedAt: T - 90 * DAY_MS });
    await setState(d, T);
    expect(lastUsed(d)).toBe(T);
  });

  test('without last-used.json the state.json mtime is used', async () => {
    const d = mkStorage();
    await setState(d, T);
    expect(lastUsed(d)).toBe(T);
  });

  test('without last-used.json or state.json the folder mtime is used', async () => {
    const c = mkStorage();
    await fsp.rm(join(c, 'state.json'));
    const t2 = new Date(1_600_000_000_000);
    await fsp.utimes(c, t2, t2);
    expect(lastUsed(c)).toBe(1_600_000_000_000);
  });

  test('a corrupt last-used.json falls back to state.json mtime', async () => {
    const d = mkStorage();
    writeFileSync(join(d, 'last-used.json'), 'not json');
    await setState(d, T);
    expect(lastUsed(d)).toBe(T);
  });

  test('a future at is kept as the last use (not pruned)', async () => {
    const future = Date.now() + 1e12;
    const d = mkStorage({ lastUsedAt: future });
    // mtimeMs can carry sub-ms float error after utimes, so allow 1 s.
    expect(lastUsed(d)).toBeGreaterThan(future - 1000);
    const r = await pruneStorage({ pruneDays: 30 });
    expect(r.deleted).toEqual([]);
    expect(existsSync(d)).toBe(true);
  });

  test('a negative at is ignored and the state.json mtime is used', async () => {
    const d = mkStorage({ lastUsedAt: -1 });
    await setState(d, T);
    expect(lastUsed(d)).toBe(T);
  });

  test('a non-number at is ignored and the state.json mtime is used', async () => {
    const d = mkStorage();
    writeFileSync(join(d, 'last-used.json'), JSON.stringify({ at: 'x' }));
    await setState(d, T);
    expect(lastUsed(d)).toBe(T);
  });

  test('at 0 does not make a folder look ancient when state.json exists', async () => {
    const d = mkStorage({ lastUsedAt: 0 });
    await setState(d, T);
    expect(lastUsed(d)).toBe(T);
  });

  test('when every stat fails, lastUsed is now (the folder is kept, never pruned)', async () => {
    const before = Date.now();
    const missing = join(home, 'deadbeefdeadbeef');
    const got = lastUsed(missing);
    expect(got).toBeGreaterThanOrEqual(before);
    expect(got).toBeLessThanOrEqual(Date.now());
  });

  test('dirSize sums files; a past deadline stops the walk', async () => {
    const d = mkStorage({ baselines: 1 });
    writeFileSync(join(d, 'big'), Buffer.alloc(1000));
    const full = await dirSize(d);
    expect(full).toBeGreaterThanOrEqual(1000);
    expect(await dirSize(d, Date.now() - 1)).toBeLessThan(full);
    expect(await dirSize(join(home, 'gone'))).toBe(0);
  });
});

describe('deleteStorage', () => {
  test('happy path: idle folder with no pending copies is removed', async () => {
    const d = mkStorage();
    expect(await deleteStorage(d)).toEqual({ ok: true });
    expect(existsSync(d)).toBe(false);
  });

  test('leaves no aside folder behind', async () => {
    const d = mkStorage();
    await deleteStorage(d);
    expect(readdirSync(home)).toEqual([]);
  });

  test('refuses when running, even with allowPending and allowOpen; nothing is removed', async () => {
    const d = mkStorage({ running: true, baselines: 1 });
    for (const opts of [undefined, { allowPending: true, allowOpen: true }]) {
      expect(await deleteStorage(d, opts)).toEqual({ ok: false, reason: 'running' });
      expect(existsSync(join(d, 'state.json'))).toBe(true);
      expect(existsSync(join(d, 'baselines', 'b0.json'))).toBe(true);
    }
  });

  test('refuses when the snapshot lock is held; nothing is removed', async () => {
    const d = mkStorage({ baselines: 1 });
    let res: unknown;
    await withSnapshotLock(d, async () => {
      res = await deleteStorage(d, { allowPending: true, allowOpen: true });
    });
    expect(res).toEqual({ ok: false, reason: 'locked' });
    expect(existsSync(join(d, 'baselines', 'b0.json'))).toBe(true);
    expect(readdirSync(home)).toEqual([path.basename(d)]);
  });

  test('a stale lock (dead pid) does not block', async () => {
    const d = mkStorage();
    writeFileSync(join(d, 'snapshot.lock'), '2147483646');
    expect(await deleteStorage(d)).toEqual({ ok: true });
    expect(existsSync(d)).toBe(false);
  });

  test('refuses with pending copies unless allowPending', async () => {
    const d = mkStorage({ baselines: 2 });
    expect(await deleteStorage(d)).toEqual({ ok: false, reason: 'pending' });
    expect(existsSync(join(d, 'baselines', 'b1.json'))).toBe(true);
    expect(await deleteStorage(d, { allowPending: true })).toEqual({ ok: true });
    expect(existsSync(d)).toBe(false);
  });

  test('refuses an open folder (live root.json) unless allowOpen', async () => {
    const d = mkStorage({ root: true });
    expect(await deleteStorage(d)).toEqual({ ok: false, reason: 'open' });
    expect(existsSync(join(d, 'root.json'))).toBe(true);
    expect(await deleteStorage(d, { allowOpen: true })).toEqual({ ok: true });
    expect(existsSync(d)).toBe(false);
  });

  test('a root.json of a dead window does not make the folder open', async () => {
    const d = mkStorage();
    writeFileSync(join(d, 'root.json'), JSON.stringify({ projectDir: 'x:/p', owners: { '2147483646': [] } }));
    expect(await deleteStorage(d)).toEqual({ ok: true });
  });

  test('the decision uses the state read inside the lock', async () => {
    const d = mkStorage();
    const realMkdir = fsp.mkdir.bind(fsp);
    // withSnapshotLock calls mkdir first, before it takes the lock: flip the state at that moment.
    vi.spyOn(fsp, 'mkdir').mockImplementation(((p: unknown, o: unknown) => {
      if (String(p) === d) writeFileSync(join(d, 'state.json'), JSON.stringify({ running: true, updatedAt: '' }));
      return (realMkdir as (a: unknown, b: unknown) => Promise<unknown>)(p, o);
    }) as never);
    expect(await deleteStorage(d)).toEqual({ ok: false, reason: 'running' });
    expect(existsSync(join(d, 'state.json'))).toBe(true);
  });

  test('pending copies that appear before the lock are seen inside it', async () => {
    const d = mkStorage();
    const realMkdir = fsp.mkdir.bind(fsp);
    vi.spyOn(fsp, 'mkdir').mockImplementation(((p: unknown, o: unknown) => {
      if (String(p) === d) writeFileSync(join(d, 'baselines', 'late.json'), '{}');
      return (realMkdir as (a: unknown, b: unknown) => Promise<unknown>)(p, o);
    }) as never);
    expect(await deleteStorage(d)).toEqual({ ok: false, reason: 'pending' });
    expect(existsSync(join(d, 'baselines', 'late.json'))).toBe(true);
  });

  test('no removal happens before all checks pass (refusals never call rm on the folder or rename it)', async () => {
    const rm = vi.spyOn(fsp, 'rm');
    const rename = vi.spyOn(fsp, 'rename');
    const cases: Array<[string, Parameters<typeof deleteStorage>[1]]> = [
      [mkStorage({ running: true }), undefined],
      [mkStorage({ baselines: 1 }), undefined],
      [mkStorage({ root: true }), undefined],
    ];
    for (const [d, o] of cases) await deleteStorage(d, o);
    expect(rename).not.toHaveBeenCalled();
    for (const call of rm.mock.calls) expect(path.basename(String(call[0]))).toBe('snapshot.lock'); // only the lock file itself
  });

  test('never deletes a path that is not a storage dir', async () => {
    const mk = mkStorage();
    const commit = join(home, 'commit-msg');
    mkdirSync(commit);
    writeFileSync(join(commit, 'keep.txt'), 'x');
    const outside = await fsp.mkdtemp(join(os.tmpdir(), '0123456789abcdef-'));
    const otherRoot = await fsp.mkdtemp(join(os.tmpdir(), 'cr-sadmin-other-'));
    const hexElsewhere = join(otherRoot, 'aaaaaaaaaaaaaaaa');
    mkdirSync(hexElsewhere);
    writeFileSync(join(hexElsewhere, 'state.json'), JSON.stringify({ running: false, updatedAt: '' }));
    const nestedHex = join(mk, 'bbbbbbbbbbbbbbbb');
    mkdirSync(nestedHex);
    const dotdot = `${home}${path.sep}commit-msg${path.sep}..${path.sep}commit-msg`;
    const dotdotHex = `${home}${path.sep}zzz${path.sep}..${path.sep}${path.basename(mk)}`;
    try {
      const bad = [commit, home, os.tmpdir(), hexElsewhere, nestedHex, dotdot, dotdotHex, join(home, 'abc'), join(commit, 'keep.txt'), `${mk}/..`];
      for (const p of bad) {
        expect(await deleteStorage(p), p).toEqual({ ok: false, reason: 'not-a-storage-dir' });
      }
      expect(existsSync(join(commit, 'keep.txt'))).toBe(true);
      expect(existsSync(hexElsewhere)).toBe(true);
      expect(existsSync(nestedHex)).toBe(true);
      expect(existsSync(mk)).toBe(true);
      expect(existsSync(os.tmpdir())).toBe(true);
    } finally {
      await fsp.rm(outside, { recursive: true, force: true });
      await fsp.rm(otherRoot, { recursive: true, force: true });
    }
  });

  test('an explicit root option is the one checked', async () => {
    const other = await fsp.mkdtemp(join(os.tmpdir(), 'cr-sadmin-root2-'));
    try {
      const d = join(other, 'cccccccccccccccc');
      mkdirSync(d);
      expect(await deleteStorage(d)).toEqual({ ok: false, reason: 'not-a-storage-dir' }); // env root is `home`
      expect(await deleteStorage(d, { root: other })).toEqual({ ok: true });
      expect(existsSync(d)).toBe(false);
    } finally {
      await fsp.rm(other, { recursive: true, force: true });
    }
  });

  test('a symlink/junction named like a storage id is refused and its target is untouched', async () => {
    const target = await fsp.mkdtemp(join(os.tmpdir(), 'cr-sadmin-target-'));
    writeFileSync(join(target, 'precious.txt'), 'x');
    try {
      const link = join(home, 'dddddddddddddddd');
      await fsp.symlink(target, link, 'junction');
      expect(await deleteStorage(link, { allowPending: true, allowOpen: true })).toEqual({ ok: false, reason: 'not-a-storage-dir' });
      expect(existsSync(join(target, 'precious.txt'))).toBe(true);
    } finally {
      await fsp.rm(target, { recursive: true, force: true });
    }
  });

  test('a plain file named like a storage id is refused and kept', async () => {
    const f = join(home, 'eeeeeeeeeeeeeeee');
    writeFileSync(f, 'x');
    expect(await deleteStorage(f)).toEqual({ ok: false, reason: 'not-a-storage-dir' });
    expect(existsSync(f)).toBe(true);
  });

  test('a missing id returns ok and creates nothing', async () => {
    const d = join(home, 'ffffffffffffffff');
    expect(await deleteStorage(d)).toEqual({ ok: true });
    expect(existsSync(d)).toBe(false);
    expect(readdirSync(home)).toEqual([]);
  });

  test('a transient EBUSY on the rename is retried, then succeeds', async () => {
    const d = mkStorage();
    const real = fsp.rename.bind(fsp);
    let failed = 0;
    vi.spyOn(fsp, 'rename').mockImplementation((async (a: never, b: never) => {
      if (failed++ === 0) throw Object.assign(new Error('EBUSY: busy'), { code: 'EBUSY' });
      return real(a, b);
    }) as never);
    expect(await deleteStorage(d)).toEqual({ ok: true });
    expect(failed).toBeGreaterThan(1);
    expect(existsSync(d)).toBe(false);
  });

  test('a transient EBUSY on the removal is retried, then succeeds', async () => {
    const d = mkStorage();
    const real = fsp.rm.bind(fsp);
    let failed = 0;
    vi.spyOn(fsp, 'rm').mockImplementation((async (p: never, o: never) => {
      if (path.basename(String(p)) !== 'snapshot.lock' && failed++ === 0) throw Object.assign(new Error('EBUSY: busy'), { code: 'EBUSY' });
      return real(p, o);
    }) as never);
    expect(await deleteStorage(d)).toEqual({ ok: true });
    expect(failed).toBe(2); // one failure, one successful retry
    expect(readdirSync(home)).toEqual([]);
  });

  test('atomic: if the rename keeps failing, result is failed (no throw) and the folder stays whole', async () => {
    const d = mkStorage({ baselines: 1 });
    vi.spyOn(fsp, 'rename').mockRejectedValue(Object.assign(new Error('EPERM: nope'), { code: 'EPERM' }));
    expect(await deleteStorage(d, { allowPending: true })).toEqual({ ok: false, reason: 'failed' });
    expect(existsSync(join(d, 'state.json'))).toBe(true);
    expect(existsSync(join(d, 'baselines', 'b0.json'))).toBe(true);
  });

  test('atomic: if removing the renamed folder fails, the id folder is already gone (no half-valid folder)', async () => {
    const d = mkStorage({ baselines: 1 });
    const real = fsp.rm.bind(fsp);
    vi.spyOn(fsp, 'rm').mockImplementation((async (p: never, o: never) => {
      if (path.basename(String(p)) !== 'snapshot.lock') throw Object.assign(new Error('EPERM: nope'), { code: 'EPERM' });
      return real(p, o);
    }) as never);
    expect(await deleteStorage(d, { allowPending: true })).toEqual({ ok: true });
    expect(existsSync(d)).toBe(false);
    // The leftover is not a storage id, so it is never listed or valid.
    expect((await listStorage()).length).toBe(0);
    const left = readdirSync(home);
    expect(left).toHaveLength(1);
    expect(STORAGE_ID_RE.test(left[0])).toBe(false);
  });

  test('a lock taken by a concurrent hook right after the rename survives the delete', async () => {
    const d = mkStorage({ baselines: 1 });
    const real = fsp.rm.bind(fsp);
    let seen = false;
    vi.spyOn(fsp, 'rm').mockImplementation((async (p: never, o: never) => {
      if (path.basename(String(p)).includes('.deleted-')) {
        seen = true; // the aside removal runs after our lock was released: a hook re-creates the folder and locks it now
        mkdirSync(d);
        writeFileSync(join(d, 'snapshot.lock'), String(process.pid));
      }
      return real(p, o);
    }) as never);
    expect(await deleteStorage(d, { allowPending: true })).toEqual({ ok: true });
    expect(seen).toBe(true);
    expect(existsSync(join(d, 'snapshot.lock'))).toBe(true);
  });

  test('a folder swapped for a junction before the lock is refused and its target is untouched', async () => {
    const d = mkStorage();
    const target = await fsp.mkdtemp(join(os.tmpdir(), 'cr-sadmin-target-'));
    writeFileSync(join(target, 'precious.txt'), 'x');
    const realMkdir = fsp.mkdir.bind(fsp);
    vi.spyOn(fsp, 'mkdir').mockImplementation((async (p: never, o: never) => {
      if (String(p) === d) {
        await fsp.rm(d, { recursive: true, force: true });
        await fsp.symlink(target, d, 'junction');
      }
      return (realMkdir as (a: unknown, b: unknown) => Promise<unknown>)(p, o);
    }) as never);
    try {
      expect(await deleteStorage(d, { allowPending: true, allowOpen: true })).toEqual({ ok: false, reason: 'not-a-storage-dir' });
      expect(existsSync(join(target, 'precious.txt'))).toBe(true);
    } finally {
      await fsp.rm(d, { force: true, recursive: true }).catch(() => {});
      await fsp.rm(target, { recursive: true, force: true });
    }
  });
});

describe('deleteStorage: a copy written while the storage is deleted', () => {
  const contentOf = (dir: string, rel: string): string | undefined =>
    existsSync(baselinePath(dir, rel)) ? JSON.parse(readFileSync(baselinePath(dir, rel), 'utf8')).content : undefined;
  const save = (dir: string, rel: string, text: string) => writeBaseline(join(home, 'proj'), dir, rel, Buffer.from(text));
  const asides = () => readdirSync(home).filter((f) => /\.delet(ing|ed)-/.test(f));

  /** The hook takes no lock: run `before` right before `d` is renamed aside, and `after` right after it. */
  function aroundRename(d: string, before: () => Promise<unknown>, after: () => unknown = () => {}): void {
    const real = fsp.rename.bind(fsp);
    let done = false;
    vi.spyOn(fsp, 'rename').mockImplementation((async (from: never, to: never) => {
      if (done || String(from) !== d) return real(from, to);
      done = true;
      await before();
      await real(from, to);
      await after();
    }) as never);
  }

  test('a copy written while its storage is deleted survives; the folder is back as it was', async () => {
    const d = mkStorage();
    writeFileSync(join(d, 'config.json'), '{"trackBash":false}');
    aroundRename(d, () => save(d, 'a.txt', 'before'));
    expect(await deleteStorage(d)).toEqual({ ok: false, reason: 'pending' });
    expect(contentOf(d, 'a.txt')).toBe('before');
    expect(readdirSync(d).sort()).toEqual(['baselines', 'config.json', 'project.json', 'state.json']); // and no lock left
    expect(asides()).toEqual([]);
  });

  test('the hook has already re-created the folder: both copies are there, and nothing in it is replaced', async () => {
    const d = mkStorage();
    writeFileSync(join(d, 'config.json'), '{"trackBash":false}');
    mkdirSync(join(d, 'shadow.git'));
    writeFileSync(join(d, 'shadow.git', 'HEAD'), 'ref');
    aroundRename(
      d,
      () => save(d, 'a.txt', 'before a'),
      async () => {
        await save(d, 'b.txt', 'before b');
        writeFileSync(join(d, 'state.json'), JSON.stringify({ running: true, updatedAt: 'new' }));
        writeFileSync(join(d, 'snapshot.lock'), String(process.pid)); // another hook works in the new folder
      },
    );
    expect(await deleteStorage(d)).toEqual({ ok: false, reason: 'pending' });
    expect(contentOf(d, 'a.txt')).toBe('before a');
    expect(contentOf(d, 'b.txt')).toBe('before b');
    expect(JSON.parse(readFileSync(join(d, 'state.json'), 'utf8')).updatedAt).toBe('new');
    expect(readFileSync(join(d, 'snapshot.lock'), 'utf8')).toBe(String(process.pid));
    expect(readFileSync(join(d, 'config.json'), 'utf8')).toBe('{"trackBash":false}'); // what the new folder lacks comes back too
    expect(existsSync(join(d, 'shadow.git', 'HEAD'))).toBe(true);
    expect(JSON.parse(readFileSync(join(d, 'project.json'), 'utf8')).projectDir).toBe(realDir(join(home, 'proj')));
    expect(asides()).toEqual([]);
  });

  test('a new folder made only by the lock (no project.json, no state.json) gets them back with the copy', async () => {
    const d = mkStorage();
    aroundRename(d, () => save(d, 'a.txt', 'before'), () => void mkdirSync(join(d, 'baselines'), { recursive: true }));
    expect(await deleteStorage(d)).toEqual({ ok: false, reason: 'pending' });
    expect(readdirSync(d).sort()).toEqual(['baselines', 'project.json', 'state.json']);
    expect(contentOf(d, 'a.txt')).toBe('before');
    expect(asides()).toEqual([]);
  });

  test('the same file was saved in both folders: the existing copy is not replaced and the other one is not lost', async () => {
    const d = mkStorage();
    aroundRename(d, () => save(d, 'a.txt', 'v0'), () => save(d, 'a.txt', 'v1'));
    expect(await deleteStorage(d)).toEqual({ ok: false, reason: 'pending' });
    expect(contentOf(d, 'a.txt')).toBe('v1');
    expect(asides()).toHaveLength(1);
    expect(contentOf(join(home, asides()[0]), 'a.txt')).toBe('v0');
    const r = await pruneStorage({ pruneDays: 30 });
    expect(r.swept).toEqual([]);
    expect(contentOf(d, 'a.txt')).toBe('v1');
    expect(contentOf(join(home, asides()[0]), 'a.txt')).toBe('v0');
  });

  test('a file system without hard links: the copy is still put back, and an existing one is not replaced', async () => {
    const d = mkStorage();
    vi.spyOn(fsp, 'link').mockRejectedValue(Object.assign(new Error('ENOTSUP: no links'), { code: 'ENOTSUP' }));
    aroundRename(d, async () => (await save(d, 'a.txt', 'before a'), await save(d, 'c.txt', 'c0')), async () => (await save(d, 'b.txt', 'before b'), await save(d, 'c.txt', 'c1')));
    expect(await deleteStorage(d)).toEqual({ ok: false, reason: 'pending' });
    expect([contentOf(d, 'a.txt'), contentOf(d, 'b.txt'), contentOf(d, 'c.txt')]).toEqual(['before a', 'before b', 'c1']);
    expect(asides()).toHaveLength(1);
    expect(contentOf(join(home, asides()[0]), 'c.txt')).toBe('c0');
  });

  test('a file system without hard links: a copy that is still being written is not put back half', async () => {
    const d = mkStorage();
    vi.spyOn(fsp, 'link').mockRejectedValue(Object.assign(new Error('ENOTSUP: no links'), { code: 'ENOTSUP' }));
    aroundRename(d, async () => writeFileSync(join(d, 'baselines', 'half.json'), '{"version":1,"relP'), () => void mkdirSync(d));
    expect(await deleteStorage(d)).toEqual({ ok: false, reason: 'pending' });
    expect(existsSync(join(d, 'baselines', 'half.json'))).toBe(false);
    expect(existsSync(join(home, asides()[0], 'baselines', 'half.json'))).toBe(true);
  });

  test('a copy that cannot be put back stays in the folder set aside', async () => {
    const d = mkStorage();
    aroundRename(d, () => save(d, 'a.txt', 'before'), () => (mkdirSync(d), writeFileSync(join(d, 'baselines'), 'a file in the way')));
    expect(await deleteStorage(d)).toEqual({ ok: false, reason: 'pending' });
    expect(asides()).toHaveLength(1);
    expect(contentOf(join(home, asides()[0]), 'a.txt')).toBe('before');
  });

  test('copies that cannot be listed are not taken for none', async () => {
    const d = mkStorage();
    await fsp.rm(join(d, 'baselines'), { recursive: true });
    writeFileSync(join(d, 'baselines'), 'not a folder');
    expect(await deleteStorage(d)).toEqual({ ok: false, reason: 'failed' });
    expect(existsSync(join(d, 'state.json'))).toBe(true);
  });

  test('a confirmed delete whose removal fails does not bring its copies back at the next prune', async () => {
    const d = mkStorage({ baselines: 2 });
    const real = fsp.rm.bind(fsp);
    const rm = vi.spyOn(fsp, 'rm').mockImplementation((async (p: never, o: never) => {
      if (path.basename(String(p)) !== 'snapshot.lock') throw Object.assign(new Error('EPERM: nope'), { code: 'EPERM' });
      return real(p, o);
    }) as never);
    const rename = vi.spyOn(fsp, 'rename');
    expect(await deleteStorage(d, { allowPending: true })).toEqual({ ok: true });
    expect(rename).toHaveBeenCalledTimes(1); // the name alone says that this delete was confirmed: no step in between can fail
    expect(asides()).toHaveLength(1);
    rm.mockRestore();
    const r = await pruneStorage({ pruneDays: 30 });
    expect(r.swept).toHaveLength(1);
    expect(readdirSync(home)).toEqual([]);
  });
});

describe('listStorage sizes option and dirSize batching', () => {
  test('sizes:false skips sizing (sizeBytes 0) and keeps the other fields', async () => {
    const d = mkStorage({ baselines: 2 });
    writeFileSync(join(d, 'big'), Buffer.alloc(500));
    const [e] = await listStorage(undefined, { sizes: false });
    expect(e.sizeBytes).toBe(0);
    expect(e.pending).toBe(2);
    const [f] = await listStorage();
    expect(f.sizeBytes).toBeGreaterThanOrEqual(500);
  });

  test('dirSize runs lstat calls in bounded batches and still sums every file', async () => {
    const d = mkStorage();
    for (let i = 0; i < 100; i++) writeFileSync(join(d, `f${i}`), Buffer.alloc(10));
    const real = fsp.lstat.bind(fsp);
    let active = 0;
    let peak = 0;
    vi.spyOn(fsp, 'lstat').mockImplementation((async (p: never, o: never) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 1));
      try {
        return await (real as (a: unknown, b: unknown) => Promise<unknown>)(p, o);
      } finally {
        active--;
      }
    }) as never);
    const size = await dirSize(d);
    expect(size).toBeGreaterThanOrEqual(1000);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(32);
  });
});

describe('pruneDue', () => {
  const now = 1_700_000_000_000;
  test('due when never run, not due before 24 h, due at 24 h', () => {
    expect(pruneDue(undefined, now)).toBe(true);
    expect(pruneDue(now - 23 * 3_600_000, now)).toBe(false);
    expect(pruneDue(now - 24 * 3_600_000, now)).toBe(true);
  });
});

describe('pruneStorage', () => {
  const now = 1_700_000_000_000;
  const DAY = 86_400_000;
  const ago = (d: number) => now - d * DAY;

  test('pruneDays 0 deletes nothing, even a 400-day-old folder or a leftover', async () => {
    const d = mkStorage({ lastUsedAt: ago(400) });
    mkdirSync(join(home, 'aaaaaaaaaaaaaaaa.deleting-0123abcd'));
    const r = await pruneStorage({ pruneDays: 0, now });
    expect(r.deleted).toEqual([]);
    expect(existsSync(d)).toBe(true);
    expect(existsSync(join(home, 'aaaaaaaaaaaaaaaa.deleting-0123abcd'))).toBe(true);
  });

  test('deletes a folder last used 31 days ago, keeps one used 29 days ago', async () => {
    const old = mkStorage({ lastUsedAt: ago(31) });
    const fresh = mkStorage({ lastUsedAt: ago(29) });
    const r = await pruneStorage({ pruneDays: 30, now });
    expect(r.deleted).toEqual([old]);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });

  test('keeps an old folder with a pending copy (reason pending)', async () => {
    const d = mkStorage({ lastUsedAt: ago(90), baselines: 1 });
    const r = await pruneStorage({ pruneDays: 30, now });
    expect(r.deleted).toEqual([]);
    expect(r.skipped).toEqual([{ dir: d, reason: 'pending' }]);
    expect(existsSync(join(d, 'baselines', 'b0.json'))).toBe(true);
  });

  test('keeps an old running folder (running)', async () => {
    const d = mkStorage({ lastUsedAt: ago(90), running: true });
    const r = await pruneStorage({ pruneDays: 30, now });
    expect(r.skipped).toEqual([{ dir: d, reason: 'running' }]);
    expect(existsSync(d)).toBe(true);
  });

  describe('a turn that crashed (running was never cleared)', () => {
    const iso = (d: number) => new Date(ago(d)).toISOString();

    test('prune removes a folder whose turn crashed longer ago than pruneDays', async () => {
      const d = mkStorage({ running: true, updatedAt: iso(31), lastUsedAt: ago(31) });
      const r = await pruneStorage({ pruneDays: 30, now });
      expect(r.deleted).toEqual([d]);
      expect(existsSync(d)).toBe(false);
    });

    test('kept while the state or the last use is younger than pruneDays', async () => {
      const state = mkStorage({ running: true, updatedAt: iso(29), lastUsedAt: ago(31) });
      const used = mkStorage({ running: true, updatedAt: iso(31), lastUsedAt: ago(29) });
      const both = mkStorage({ running: true, updatedAt: iso(29), lastUsedAt: ago(29) });
      const r = await pruneStorage({ pruneDays: 30, now });
      expect(r.deleted).toEqual([]);
      expect(r.skipped).toEqual([{ dir: state, reason: 'running' }]); // the other two are not old enough to be looked at
      for (const d of [state, used, both]) expect(existsSync(join(d, 'state.json'))).toBe(true);
    });

    test('kept with a pending copy (pending), when open (open), and when updatedAt cannot be read (running)', async () => {
      const pending = mkStorage({ running: true, updatedAt: iso(90), lastUsedAt: ago(90), baselines: 1 });
      const open = mkStorage({ running: true, updatedAt: iso(90), lastUsedAt: ago(90), root: true });
      const noDate = mkStorage({ running: true, updatedAt: 'x', lastUsedAt: ago(90) });
      const r = await pruneStorage({ pruneDays: 30, now });
      expect(r.deleted).toEqual([]);
      expect(r.skipped).toContainEqual({ dir: pending, reason: 'pending' });
      expect(r.skipped).toContainEqual({ dir: open, reason: 'open' });
      expect(r.skipped).toContainEqual({ dir: noDate, reason: 'running' });
      expect(existsSync(join(pending, 'baselines', 'b0.json'))).toBe(true);
    });

    test('a prompt sent between the check and the lock is seen inside the lock', async () => {
      const d = mkStorage({ running: true, updatedAt: iso(90), lastUsedAt: ago(90) });
      const realMkdir = fsp.mkdir.bind(fsp);
      vi.spyOn(fsp, 'mkdir').mockImplementation(((p: unknown, o: unknown) => {
        if (String(p) === d) writeFileSync(join(d, 'state.json'), JSON.stringify({ running: true, updatedAt: iso(0) }));
        return (realMkdir as (a: unknown, b: unknown) => Promise<unknown>)(p, o);
      }) as never);
      const r = await pruneStorage({ pruneDays: 30, now });
      expect(r.deleted).toEqual([]);
      expect(r.skipped).toEqual([{ dir: d, reason: 'running' }]);
    });

    test('a use between the check and the lock is seen inside the lock, also when the state stays old', async () => {
      const d = mkStorage({ running: true, updatedAt: iso(90), lastUsedAt: ago(90) });
      const realMkdir = fsp.mkdir.bind(fsp);
      vi.spyOn(fsp, 'mkdir').mockImplementation(((p: unknown, o: unknown) => {
        if (String(p) === d) writeFileSync(join(d, 'last-used.json'), JSON.stringify({ at: now }));
        return (realMkdir as (a: unknown, b: unknown) => Promise<unknown>)(p, o);
      }) as never);
      const r = await pruneStorage({ pruneDays: 30, now });
      expect(r.deleted).toEqual([]);
      expect(r.skipped).toEqual([{ dir: d, reason: 'running' }]);
    });

    test('only prune uses the rule: a delete by Clean Up or Disable still refuses', async () => {
      const d = mkStorage({ running: true, updatedAt: '2001-01-01T00:00:00.000Z', lastUsedAt: 1_000_000_000_000 });
      expect(await deleteStorage(d, { allowPending: true, allowOpen: true })).toEqual({ ok: false, reason: 'running' });
      expect(await planDisable(d)).toEqual({ kind: 'refuse', reason: 'running' });
    });
  });

  test('keeps an old folder whose lock is held (locked)', async () => {
    const d = mkStorage({ lastUsedAt: ago(90) });
    let r: Awaited<ReturnType<typeof pruneStorage>> | undefined;
    await withSnapshotLock(d, async () => {
      r = await pruneStorage({ pruneDays: 30, now });
    });
    expect(r?.deleted).toEqual([]);
    expect(r?.skipped).toEqual([{ dir: d, reason: 'locked' }]);
    expect(existsSync(join(d, 'state.json'))).toBe(true);
  });

  test('keeps an old folder open in a live window (open)', async () => {
    const d = mkStorage({ lastUsedAt: ago(90), root: true });
    const r = await pruneStorage({ pruneDays: 30, now });
    expect(r.skipped).toEqual([{ dir: d, reason: 'open' }]);
    expect(existsSync(d)).toBe(true);
  });

  test('without last-used.json the state.json mtime decides', async () => {
    const old = mkStorage();
    const fresh = mkStorage();
    await fsp.utimes(join(old, 'state.json'), new Date(ago(40)), new Date(ago(40)));
    await fsp.utimes(join(fresh, 'state.json'), new Date(ago(5)), new Date(ago(5)));
    const r = await pruneStorage({ pruneDays: 30, now });
    expect(r.deleted).toEqual([old]);
    expect(existsSync(fresh)).toBe(true);
  });

  test('an empty id folder (left by the lock mkdir) counts as 0 pending and is pruned once old', async () => {
    const empty = join(home, 'bbbbbbbbbbbbbbbb');
    mkdirSync(empty);
    await fsp.utimes(empty, new Date(ago(40)), new Date(ago(40)));
    const young = join(home, 'cccccccccccccccc');
    mkdirSync(young);
    await fsp.utimes(young, new Date(ago(1)), new Date(ago(1)));
    const r = await pruneStorage({ pruneDays: 30, now });
    expect(r.deleted).toEqual([empty]);
    expect(existsSync(empty)).toBe(false);
    expect(existsSync(young)).toBe(true);
  });

  test('never touches commit-msg/ or other non-id entries', async () => {
    mkdirSync(join(home, 'commit-msg'));
    writeFileSync(join(home, 'commit-msg', 'x.txt'), 'x');
    mkdirSync(join(home, 'notes'));
    writeFileSync(join(home, 'fs-probe.json'), '{}');
    await fsp.utimes(join(home, 'commit-msg'), new Date(ago(400)), new Date(ago(400)));
    await pruneStorage({ pruneDays: 30, now });
    expect(readdirSync(home).sort()).toEqual(['commit-msg', 'fs-probe.json', 'notes']);
    expect(existsSync(join(home, 'commit-msg', 'x.txt'))).toBe(true);
  });

  test('one folder failing to delete is reported and does not stop the others', async () => {
    const a = mkStorage({ lastUsedAt: ago(60) });
    const b = mkStorage({ lastUsedAt: ago(60) });
    const real = fsp.rename.bind(fsp);
    vi.spyOn(fsp, 'rename').mockImplementation((async (from: never, to: never) => {
      if (String(from) === a) throw Object.assign(new Error('EPERM: nope'), { code: 'EPERM' });
      return (real as (x: unknown, y: unknown) => Promise<unknown>)(from, to);
    }) as never);
    const r = await pruneStorage({ pruneDays: 30, now });
    expect(r.deleted).toEqual([b]);
    expect(r.skipped).toEqual([{ dir: a, reason: 'failed' }]);
    expect(existsSync(a)).toBe(true);
  });

  test('logs one line per deleted and skipped folder', async () => {
    mkStorage({ lastUsedAt: ago(60) });
    mkStorage({ lastUsedAt: ago(60), baselines: 1 });
    const lines: string[] = [];
    await pruneStorage({ pruneDays: 30, now, log: (m) => lines.push(m) });
    expect(lines.filter((l) => /deleted/i.test(l))).toHaveLength(1);
    expect(lines.filter((l) => /pending/i.test(l))).toHaveLength(1);
  });

  describe('sweep of <id>.deleting-<hex> leftovers', () => {
    test('removes real leftover directories regardless of age; leaves similar names alone', async () => {
      const left = join(home, 'aaaaaaaaaaaaaaaa.deleting-0123abcd');
      mkdirSync(join(left, 'baselines'), { recursive: true });
      writeFileSync(join(left, 'state.json'), '{}');
      const keep = ['aaaaaaaaaaaaaaaa.deleting-0123abc', 'aaaaaaaaaaaaaaaa.deleting-0123abcdef', 'aaaaaaaaaaaaaaa.deleting-0123abcd', 'ABCDEFABCDEFABCD.deleting-0123abcd', 'aaaaaaaaaaaaaaaa.deleting-0123abcG'];
      for (const k of keep) mkdirSync(join(home, k));
      writeFileSync(join(home, 'bbbbbbbbbbbbbbbb.deleting-0123abcd'), 'a plain file');
      const r = await pruneStorage({ pruneDays: 30, now });
      expect(existsSync(left)).toBe(false);
      for (const k of keep) expect(existsSync(join(home, k))).toBe(true);
      expect(existsSync(join(home, 'bbbbbbbbbbbbbbbb.deleting-0123abcd'))).toBe(true);
      expect(r.swept).toEqual([left]);
    });

    test('a delete that crashed before it could put a copy back: the folder comes back, the copy is not swept', async () => {
      const left = join(home, 'aaaaaaaaaaaaaaaa.deleting-0123abcd');
      mkdirSync(join(left, 'baselines'), { recursive: true });
      writeFileSync(join(left, 'baselines', 'b.json'), '{}');
      writeFileSync(join(left, 'state.json'), JSON.stringify({ running: false, updatedAt: '' }));
      writeFileSync(join(left, 'snapshot.lock'), '2147483646-dead');
      const r = await pruneStorage({ pruneDays: 30, now });
      const back = join(home, 'aaaaaaaaaaaaaaaa');
      expect(r).toMatchObject({ deleted: [], swept: [] });
      expect(existsSync(left)).toBe(false);
      expect(readdirSync(join(back, 'baselines'))).toEqual(['b.json']);
      expect(existsSync(join(back, 'state.json'))).toBe(true);
      expect(await deleteStorage(back)).toEqual({ ok: false, reason: 'pending' }); // the crashed holder's lock does not block it
    });

    test('the same with a new folder in use: the copy is added to it, and only then the leftover goes', async () => {
      const left = join(home, 'aaaaaaaaaaaaaaaa.deleting-0123abcd');
      mkdirSync(join(left, 'baselines'), { recursive: true });
      writeFileSync(join(left, 'baselines', 'old.json'), '{"o":1}');
      const cur = mkStorage({ id: 'aaaaaaaaaaaaaaaa', baselines: 1 });
      await pruneStorage({ pruneDays: 30, now });
      expect(readdirSync(join(cur, 'baselines')).sort()).toEqual(['b0.json', 'old.json']);
      expect(existsSync(left)).toBe(false);
    });

    test('a leftover whose copies cannot be put back is kept and reported as pending', async () => {
      const left = join(home, 'aaaaaaaaaaaaaaaa.deleting-0123abcd');
      mkdirSync(join(left, 'baselines'), { recursive: true });
      writeFileSync(join(left, 'baselines', 'b.json'), '{"o":1}');
      const cur = mkStorage({ id: 'aaaaaaaaaaaaaaaa' });
      writeFileSync(join(cur, 'baselines', 'b.json'), '{"o":2}');
      const lines: string[] = [];
      const r = await pruneStorage({ pruneDays: 30, now, log: (m) => lines.push(m) });
      expect(r.swept).toEqual([]);
      expect(r.skipped).toContainEqual({ dir: left, reason: 'pending' });
      expect(lines.filter((l) => l.includes(path.basename(left)) && l.includes('pending'))).toHaveLength(1);
      expect(readFileSync(join(left, 'baselines', 'b.json'), 'utf8')).toBe('{"o":1}');
      expect(readFileSync(join(cur, 'baselines', 'b.json'), 'utf8')).toBe('{"o":2}');
    });

    test('does not follow a link named like a leftover', async () => {
      const target = await fsp.mkdtemp(join(os.tmpdir(), 'cr-sweep-target-'));
      writeFileSync(join(target, 'keep.txt'), 'k');
      const link = join(home, 'aaaaaaaaaaaaaaaa.deleting-0123abcd');
      try {
        symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
        const r = await pruneStorage({ pruneDays: 30, now });
        expect(r.swept).toEqual([]);
        expect(existsSync(join(target, 'keep.txt'))).toBe(true);
      } finally {
        await fsp.rm(target, { recursive: true, force: true });
      }
    });

    test('a leftover that cannot be removed is reported in skipped and the rest goes on', async () => {
      const left = join(home, 'aaaaaaaaaaaaaaaa.deleting-0123abcd');
      mkdirSync(left);
      const old = mkStorage({ lastUsedAt: ago(60) });
      const real = fsp.rm.bind(fsp);
      vi.spyOn(fsp, 'rm').mockImplementation((async (p: never, o: never) => {
        if (String(p) === left) throw Object.assign(new Error('EPERM: nope'), { code: 'EPERM' });
        return (real as (x: unknown, y: unknown) => Promise<unknown>)(p, o);
      }) as never);
      const r = await pruneStorage({ pruneDays: 30, now });
      expect(r.deleted).toEqual([old]);
      expect(r.skipped).toContainEqual({ dir: left, reason: 'failed' });
    });
  });
});

describe('planDisable', () => {
  test('running gives refuse/running', async () => {
    const d = mkStorage({ running: true, baselines: 2 });
    expect(await planDisable(d)).toEqual({ kind: 'refuse', reason: 'running' });
  });

  test('a held lock gives refuse/locked', async () => {
    const d = mkStorage({ baselines: 1 });
    let plan: unknown;
    await withSnapshotLock(d, async () => {
      plan = await planDisable(d);
    });
    expect(plan).toEqual({ kind: 'refuse', reason: 'locked' });
    expect(existsSync(join(d, 'baselines', 'b0.json'))).toBe(true);
  });

  test('nothing pending gives delete', async () => {
    const d = mkStorage();
    expect(await planDisable(d)).toEqual({ kind: 'delete' });
  });

  test('three copies give ask with pending 3', async () => {
    const d = mkStorage({ baselines: 3 });
    expect(await planDisable(d)).toEqual({ kind: 'ask', pending: 3, history: NO_HISTORY });
  });

  test('copies that cannot be listed give refuse/unreadable, never delete', async () => {
    const d = mkStorage();
    await fsp.rm(join(d, 'baselines'), { recursive: true });
    writeFileSync(join(d, 'baselines'), 'not a folder');
    expect(await planDisable(d)).toEqual({ kind: 'refuse', reason: 'unreadable' });
  });

  test('a missing storage folder gives delete and creates nothing', async () => {
    const d = join(home, '0123456789abcdef');
    expect(await planDisable(d)).toEqual({ kind: 'delete' });
    expect(existsSync(d)).toBe(false);
    expect(readdirSync(home)).toEqual([]);
  });

  test('a stale lock (dead pid) does not refuse', async () => {
    const d = mkStorage({ baselines: 1 });
    writeFileSync(join(d, 'snapshot.lock'), '2147483646');
    expect(await planDisable(d)).toEqual({ kind: 'ask', pending: 1, history: NO_HISTORY });
  });
});

describe('history in storage', () => {
  test('planDisable reports history when nothing is pending', async () => {
    const d = mkStorage();
    addHistory(d);
    expect(await planDisable(d)).toEqual({ kind: 'ask', pending: 0, history: ONE_PROMPT });
  });

  test('history that cannot be listed gives refuse/unreadable, never delete', async () => {
    const d = mkStorage();
    writeFileSync(join(d, 'history'), 'not a folder');
    expect(await planDisable(d)).toEqual({ kind: 'refuse', reason: 'unreadable' });
  });

  test('listStorage reports the history size', async () => {
    const d = mkStorage();
    addHistory(d);
    expect((await listStorage())[0].history).toEqual(ONE_PROMPT);
  });

  test('listStorage still lists a folder whose history cannot be listed, and says so in the row', async () => {
    const d = mkStorage();
    writeFileSync(join(d, 'history'), 'not a folder');
    const [e] = await listStorage();
    expect(e.history).toEqual(NO_HISTORY);
    expect(e.historyUnreadable).toBe(true);
    expect(formatRow(e, Date.now()).description).toContain('history could not be read');
  });

  test('the Clean Up row names the history and its size', async () => {
    addHistory(mkStorage());
    const [e] = await listStorage();
    expect(formatRow(e, Date.now()).description).toContain('1 prompt in history (2.0 MB)');
  });

  test('deleteStorage refuses history that was not allowed, also with allowPending', async () => {
    const d = mkStorage();
    const copy = addHistory(d);
    expect(await deleteStorage(d)).toEqual({ ok: false, reason: 'history' });
    expect(await deleteStorage(d, { allowPending: true, allowOpen: true })).toEqual({ ok: false, reason: 'history' });
    expect(existsSync(copy)).toBe(true);
    expect(await deleteStorage(d, { allowHistory: true })).toEqual({ ok: true });
    expect(existsSync(d)).toBe(false);
  });

  test('history added between the check and the rename is put back', async () => {
    const d = mkStorage();
    const rename = fsp.rename.bind(fsp);
    let added = '';
    vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
      if (!added && String(from) === d) added = addHistory(d);
      await rename(from, to);
    });
    expect(await deleteStorage(d)).toEqual({ ok: false, reason: 'history' });
    expect(existsSync(added)).toBe(true);
  });

  /** A delete during which a prompt saves history, and a hook makes the folder again before it is put back. */
  async function deleteWhileHooksSave(d: string, again: () => void, opts: Parameters<typeof deleteStorage>[1] = {}) {
    const rename = fsp.rename.bind(fsp);
    let late = '';
    const spy = vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
      if (late || String(from) !== d) return rename(from, to);
      late = addHistory(d);
      await rename(from, to);
      again();
    });
    const result = await deleteStorage(d, opts);
    spy.mockRestore();
    return { result, late };
  }
  const asides = () => readdirSync(home).filter((n) => /\.delet(ing|ed)-/.test(n));

  test('history is put back next to the history a hook has made meanwhile', async () => {
    const d = mkStorage();
    let fresh = '';
    const { result, late } = await deleteWhileHooksSave(d, () => (fresh = addHistory(d, 1_766_000_005_000)));
    expect(result).toEqual({ ok: false, reason: 'history' });
    expect([late, fresh].map((f) => existsSync(f))).toEqual([true, true]);
    expect(asides()).toEqual([]);
  });

  test('history that cannot be put back is never deleted, also after a confirmed delete and by auto-prune', async () => {
    const d = mkStorage();
    const { result, late } = await deleteWhileHooksSave(
      d,
      () => writeFileSync(addHistory(d), 'the entry the hook made'),
      { allowPending: true },
    );
    expect(result).toEqual({ ok: false, reason: 'history' });
    expect(readFileSync(late, 'utf8')).toBe('the entry the hook made');
    const kept = () => asides().map((n) => readFileSync(join(home, n, path.relative(d, late)), 'utf8'));
    expect(kept()).toEqual([expect.stringContaining('"content":"old"')]);
    await pruneStorage({ pruneDays: 30 });
    expect(kept()).toEqual([expect.stringContaining('"content":"old"')]);
  });

  test('history alone does not protect an unused folder from auto-prune', async () => {
    const now = Date.now();
    const d = mkStorage({ lastUsedAt: now - 40 * 86_400_000 });
    addHistory(d);
    expect((await pruneStorage({ pruneDays: 30, now })).deleted).toEqual([d]);
  });

  test('Compact does not touch history', async () => {
    const d = mkStorage();
    const copy = addHistory(d);
    const before = readFileSync(copy, 'utf8');
    expect(await compactStorage(d)).toMatchObject({ ok: true });
    expect(readFileSync(copy, 'utf8')).toBe(before);
  });
});

describe('Clean Up Storage with history', () => {
  const run = () => runCleanUp({ storeFor: () => undefined, resetFolder() {} } as never, { appendLine() {} } as never, undefined, []);
  afterEach(() => {
    setCleanUpForTests(undefined);
    vs.answer = undefined;
  });

  test('a folder with history asks first, says the history is deleted, and Cancel keeps it', async () => {
    const d = mkStorage();
    addHistory(d);
    setCleanUpForTests(async () => ({ action: 'Delete', picks: [d] }));
    vs.messages = [];
    await run();
    expect(vs.messages[0]).toContain('history of 1 prompt');
    expect(vs.messages[0]).toContain('The history is deleted too.');
    expect(existsSync(d)).toBe(true);
    vs.answer = 'Delete';
    await run();
    expect(existsSync(d)).toBe(false);
  });

  test('history added after the row was shown keeps the folder', async () => {
    const d = mkStorage();
    let copy = '';
    setCleanUpForTests(async () => {
      copy = addHistory(d);
      return { action: 'Delete', picks: [d] };
    });
    vs.messages = [];
    await run();
    expect(existsSync(copy)).toBe(true);
    expect(vs.messages.join('\n')).toContain('history');
  });
});

describe('Disable for this Workspace', () => {
  const subs: { dispose(): void }[] = [];
  const settings = (dir: string) => join(dir, '.claude', 'settings.local.json');
  const copies = (dir: string) => pendingCount(storageDirFor(dir));

  /** Two workspace folders with our hooks on; returns their paths and a function that runs the command. */
  function setUp(): { a: string; b: string; disable: () => Promise<void> } {
    const ext = join(home, 'ext');
    const [a, b] = ['proj-a', 'proj-b'].map((n) => {
      mkdirSync(join(home, n, '.claude'), { recursive: true });
      writeFileSync(settings(join(home, n)), JSON.stringify(mergeHooks({}, join(ext, 'dist', 'hook.js'))));
      mkdirSync(join(storageDirFor(join(home, n)), 'baselines'), { recursive: true });
      return join(home, n);
    });
    vs.folders = [a, b].map((p, index) => ({ uri: { fsPath: p, toString: () => p }, name: path.basename(p), index }));
    const ctx = { extensionPath: ext, subscriptions: subs, globalState: { get: (_k: string, d: unknown) => d, update: async () => {} } };
    registerInstaller(ctx as never, { appendLine() {} } as never, {
      beforeDisable: (f) => confirmDisableStorage(f, undefined as never),
      recheckDisable: (f) => refusalOf(f.uri.fsPath),
    });
    vs.messages = [];
    return { a, b, disable: vs.commands.get('claudeReview.disable')! };
  }

  afterEach(() => {
    for (const s of subs.splice(0)) s.dispose();
    setDisablePromptForTests(undefined);
    vs.folders = [];
  });

  test('a copy saved in one folder while the question about the other is open is kept, and the user is told', async () => {
    const { a, b, disable } = setUp();
    await writeBaseline(b, storageDirFor(b), 'b.txt', Buffer.from('b'));
    setDisablePromptForTests(async () => {
      await writeBaseline(a, storageDirFor(a), 'a.txt', Buffer.from('a')); // a whole turn in A; nobody was asked about it
      return 'Delete';
    });
    await disable();
    expect(copies(a)).toBe(1);
    expect(existsSync(storageDirFor(b))).toBe(false); // confirmed
    expect(existsSync(settings(a)) && readFileSync(settings(a), 'utf8').includes('--claude-review')).toBe(false);
    expect(vs.messages).toContain('Claude Reviewer: hooks removed in proj-a, but its Undo data was kept. It has changes to review.');
  });

  test('copies that cannot be listed: the folder is left as it is, and the message says why', async () => {
    const { a, disable } = setUp();
    await fsp.rm(join(storageDirFor(a), 'baselines'), { recursive: true });
    writeFileSync(join(storageDirFor(a), 'baselines'), 'not a folder');
    await disable();
    expect(readFileSync(settings(a), 'utf8')).toContain('--claude-review');
    expect(existsSync(join(storageDirFor(a), 'baselines'))).toBe(true);
    expect(vs.messages).toEqual([
      'Claude Reviewer: not disabled in proj-a. The saved changes there could not be read, so nothing was removed. Try again.',
      'Claude Reviewer disabled in proj-b.',
    ]);
    expect(await refusalOf(a)).toBeUndefined(); // Remove Hooks From All Folders touches no data, so it may go on
  });

  test('history alone is asked about: Delete removes it, Keep data keeps it', async () => {
    const { a, b, disable } = setUp();
    addHistory(storageDirFor(a));
    const kept = addHistory(storageDirFor(b));
    const asked: unknown[] = [];
    setDisablePromptForTests(async (pending, history) => (asked.push([pending, history.turns]), asked.length === 1 ? 'Delete' : 'Keep data'));
    await disable();
    expect(asked).toEqual([[0, 1], [0, 1]]);
    expect(existsSync(storageDirFor(a))).toBe(false);
    expect(existsSync(kept)).toBe(true);
    expect(readFileSync(settings(b), 'utf8')).not.toContain('--claude-review');
  });

  test('the question names the history, and Cancel changes nothing', async () => {
    const { a, disable } = setUp();
    const copy = addHistory(storageDirFor(a));
    await disable(); // the modal is dismissed
    expect(vs.messages[0]).toBe('proj-a has the history of 1 prompt. Disable and delete it?');
    expect(existsSync(copy)).toBe(true);
    expect(readFileSync(settings(a), 'utf8')).toContain('--claude-review');
  });

  test('a change saved while only the history was asked about is kept', async () => {
    const { a, disable } = setUp();
    const copy = addHistory(storageDirFor(a));
    setDisablePromptForTests(async () => {
      await writeBaseline(a, storageDirFor(a), 'new.txt', Buffer.from('n'));
      return 'Delete';
    });
    await disable();
    expect(copies(a)).toBe(1);
    expect(existsSync(copy)).toBe(true);
  });

  test('history added while the question is open is kept, asked folder or not', async () => {
    const { a, b, disable } = setUp();
    await writeBaseline(b, storageDirFor(b), 'b.txt', Buffer.from('b'));
    const added: string[] = [];
    setDisablePromptForTests(async () => {
      added.push(addHistory(storageDirFor(a)), addHistory(storageDirFor(b)));
      return 'Delete';
    });
    await disable();
    expect(added.map((f) => existsSync(f))).toEqual([true, true]); // a had nothing to ask about, b was asked about its changes only
  });
});

describe('compactStorage', () => {
  const run = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const mkRepo = (gitDir: string): string => {
    mkdirSync(path.dirname(gitDir), { recursive: true });
    execFileSync('git', ['init', '--bare', '-q', gitDir]);
    // An unreferenced loose object: `gc --prune=now` removes it, so its absence proves gc ran on this repo.
    return execFileSync('git', [`--git-dir=${gitDir}`, 'hash-object', '-w', '--stdin'], { input: `junk ${gitDir}`, encoding: 'utf8' }).trim();
  };
  const hasObject = (gitDir: string, sha: string): boolean => existsSync(join(gitDir, 'objects', sha.slice(0, 2), sha.slice(2)));

  test('runs gc --prune=now on shadow.git and each nested shadow, returns the count', async () => {
    const d = mkStorage();
    const top = join(d, 'shadow.git');
    const n1 = join(d, 'shadow-nested', 'a'.repeat(40) + '.git');
    const n2 = join(d, 'shadow-nested', 'b'.repeat(40) + '.git');
    const shas = [mkRepo(top), mkRepo(n1), mkRepo(n2)];
    writeFileSync(join(d, 'shadow-nested', 'readme.txt'), 'not a repo');
    for (const [i, g] of [top, n1, n2].entries()) expect(hasObject(g, shas[i])).toBe(true);
    expect(await compactStorage(d)).toEqual({ ok: true, repos: 3, failed: [], skipped: 0 });
    for (const [i, g] of [top, n1, n2].entries()) expect(hasObject(g, shas[i])).toBe(false);
    expect(existsSync(join(d, 'snapshot.lock'))).toBe(false);
  }, 30_000);

  test('never touches a git repo that is not a shadow repo', async () => {
    const d = mkStorage();
    mkRepo(join(d, 'shadow.git'));
    const other = join(d, 'other.git');
    const sha = mkRepo(other);
    const outside = join(home, 'project-repo');
    const osha = mkRepo(outside);
    expect(await compactStorage(d)).toEqual({ ok: true, repos: 1, failed: [], skipped: 0 });
    expect(hasObject(other, sha)).toBe(true);
    expect(hasObject(outside, osha)).toBe(true);
  }, 30_000);

  test('no shadow repos: ok with 0', async () => {
    expect(await compactStorage(mkStorage())).toEqual({ ok: true, repos: 0, failed: [], skipped: 0 });
  });

  test('running: refuses and runs no git', async () => {
    const d = mkStorage({ running: true });
    const sha = mkRepo(join(d, 'shadow.git'));
    expect(await compactStorage(d)).toEqual({ ok: false, reason: 'running' });
    expect(hasObject(join(d, 'shadow.git'), sha)).toBe(true);
  }, 30_000);

  test('locked: refuses and runs no git; the foreign lock stays', async () => {
    const d = mkStorage();
    const sha = mkRepo(join(d, 'shadow.git'));
    writeFileSync(join(d, 'snapshot.lock'), String(process.pid));
    expect(await compactStorage(d)).toEqual({ ok: false, reason: 'locked' });
    expect(hasObject(join(d, 'shadow.git'), sha)).toBe(true);
    expect(existsSync(join(d, 'snapshot.lock'))).toBe(true);
  }, 30_000);

  test('not a storage dir: refuses', async () => {
    mkdirSync(join(home, 'commit-msg'));
    expect(await compactStorage(join(home, 'commit-msg'))).toEqual({ ok: false, reason: 'not-a-storage-dir' });
    expect(await compactStorage(join(home, '..', path.basename(home), 'zzzz'))).toEqual({ ok: false, reason: 'not-a-storage-dir' });
  });

  test('a missing git binary counts the repo as not compacted instead of throwing', async () => {
    const d = mkStorage();
    mkRepo(join(d, 'shadow.git'));
    const r = await compactStorage(d, { git: join(home, 'no-such-git') });
    expect(r).toMatchObject({ ok: true, repos: 0, skipped: 0 });
    if (!r.ok) throw new Error('unreachable');
    expect(r.failed).toHaveLength(1);
    expect(r.failed[0].repo).toBe('shadow.git');
    expect(r.failed[0].message).toMatch(/git not found/);
  });

  test('git cannot be started at all (no free file handles): reported, nothing is thrown', async () => {
    const d = mkStorage();
    mkRepo(join(d, 'shadow.git'));
    // Node then returns a child without pid and without pipes, and emits the error later.
    cp.spawn = () => {
      const child = new EventEmitter();
      process.nextTick(() => child.emit('error', Object.assign(new Error('spawn EMFILE'), { code: 'EMFILE' })));
      return child;
    };
    try {
      expect(await compactStorage(d)).toEqual({ ok: true, repos: 0, failed: [{ repo: 'shadow.git', message: 'spawn EMFILE' }], skipped: 0 });
    } finally {
      cp.spawn = undefined;
    }
  });

  test('a repo that a warm-up is still indexing is left alone; an old warm.json does not count', async () => {
    const d = mkStorage();
    const top = join(d, 'shadow.git');
    const n1 = join(d, 'shadow-nested', 'a'.repeat(40) + '.git');
    const [sha, shaN1] = [mkRepo(top), mkRepo(n1)];
    for (const g of [top, n1]) writeFileSync(join(g, 'warm.json'), JSON.stringify({ startedAt: Date.now() }));
    const old = new Date(Date.now() - 16 * 60_000);
    utimesSync(join(n1, 'warm.json'), old, old);
    const r = await compactStorage(d);
    expect(r).toMatchObject({ ok: true, repos: 1, skipped: 0, failed: [{ repo: 'shadow.git' }] });
    if (r.ok) expect(r.failed[0].message).toMatch(/still indexing/);
    expect(hasObject(top, sha)).toBe(true);
    expect(hasObject(n1, shaN1)).toBe(false);
  }, 30_000);

  const setState = (d: string, extra: object) => writeFileSync(join(d, 'state.json'), JSON.stringify({ running: false, updatedAt: '', ...extra }));

  test('a crashed run (running false, snapshot or open window left in state) is refused with busy-state, no gc', async () => {
    for (const extra of [
      { snapshot: 'a'.repeat(40) },
      { nestedSnapshots: { 'sub/x': 'b'.repeat(40) } },
      { calls: { toolu_1: { id: 'toolu_1', startedAt: Date.now() - 23 * 3_600_000, snapshot: 'c'.repeat(40) } } },
      { calls: { toolu_1: { id: 'toolu_1', snapshot: 'c'.repeat(40) } } }, // unknown age
    ]) {
      const d = mkStorage();
      const sha = mkRepo(join(d, 'shadow.git'));
      setState(d, extra);
      expect(await compactStorage(d)).toEqual({ ok: false, reason: 'busy-state' });
      expect(hasObject(join(d, 'shadow.git'), sha)).toBe(true);
    }
  }, 30_000);

  test('an unreadable state.json is refused with busy-state; a missing one is allowed', async () => {
    const d = mkStorage();
    const sha = mkRepo(join(d, 'shadow.git'));
    writeFileSync(join(d, 'state.json'), '{ not json');
    expect(await compactStorage(d)).toEqual({ ok: false, reason: 'busy-state' });
    expect(hasObject(join(d, 'shadow.git'), sha)).toBe(true);
    await fsp.rm(join(d, 'state.json'));
    expect(await compactStorage(d)).toMatchObject({ ok: true, repos: 1 });
  }, 30_000);

  test('a call window left behind more than a day ago does not block', async () => {
    const d = mkStorage();
    mkRepo(join(d, 'shadow.git'));
    setState(d, { calls: { toolu_1: { startedAt: Date.now() - 25 * 3_600_000 } } });
    expect(await compactStorage(d)).toMatchObject({ ok: true, repos: 1 });
  });

  test('a clean state (running false, empty calls) is allowed', async () => {
    const d = mkStorage();
    mkRepo(join(d, 'shadow.git'));
    setState(d, { calls: {} });
    expect(await compactStorage(d)).toMatchObject({ ok: true, repos: 1 });
  });

  test('shadow-nested as a junction to a folder outside storage: no gc runs there', async () => {
    const d = mkStorage();
    const outside = await fsp.mkdtemp(join(os.tmpdir(), 'cr-sadmin-out-'));
    try {
      const sha = mkRepo(join(outside, 'c'.repeat(40) + '.git'));
      await fsp.symlink(outside, join(d, 'shadow-nested'), 'junction');
      expect(await compactStorage(d)).toMatchObject({ ok: true, repos: 0 });
      expect(hasObject(join(outside, 'c'.repeat(40) + '.git'), sha)).toBe(true);
    } finally {
      await fsp.rm(outside, { recursive: true, force: true });
    }
  }, 30_000);

  test('a *.git junction inside shadow-nested pointing outside storage is skipped', async () => {
    const d = mkStorage();
    const outside = await fsp.mkdtemp(join(os.tmpdir(), 'cr-sadmin-out-'));
    try {
      const sha = mkRepo(join(outside, 'x.git'));
      mkdirSync(join(d, 'shadow-nested'));
      await fsp.symlink(join(outside, 'x.git'), join(d, 'shadow-nested', 'd'.repeat(40) + '.git'), 'junction');
      expect(await compactStorage(d)).toMatchObject({ ok: true, repos: 0 });
      expect(hasObject(join(outside, 'x.git'), sha)).toBe(true);
    } finally {
      await fsp.rm(outside, { recursive: true, force: true });
    }
  }, 30_000);

  test('a turn that starts between two repos stops the run; the rest is skipped and reported', async () => {
    const d = mkStorage();
    const top = join(d, 'shadow.git');
    const n1 = join(d, 'shadow-nested', 'a'.repeat(40) + '.git');
    const shaTop = mkRepo(top);
    const shaN1 = mkRepo(n1);
    const r = await compactStorage(d, { onRepoDone: () => setState(d, { running: true }) });
    expect(r).toEqual({ ok: true, repos: 1, failed: [], skipped: 1, stopped: 'running' });
    expect(hasObject(top, shaTop)).toBe(false); // the first was compacted before the turn
    expect(hasObject(n1, shaN1)).toBe(true); // the second was never touched
    expect(existsSync(join(d, 'snapshot.lock'))).toBe(false);
  }, 30_000);

  test('state that starts referencing shadow trees between two repos stops the run (no gc on referenced trees)', async () => {
    const d = mkStorage();
    mkRepo(join(d, 'shadow.git'));
    const n1 = join(d, 'shadow-nested', 'a'.repeat(40) + '.git');
    const shaN1 = mkRepo(n1);
    const r = await compactStorage(d, { onRepoDone: () => setState(d, { snapshot: 'a'.repeat(40) }) });
    expect(r).toEqual({ ok: true, repos: 1, failed: [], skipped: 1, stopped: 'busy-state' });
    expect(hasObject(n1, shaN1)).toBe(true);
  }, 30_000);

  test('the lock is free between repos', async () => {
    const d = mkStorage();
    mkRepo(join(d, 'shadow.git'));
    mkRepo(join(d, 'shadow-nested', 'a'.repeat(40) + '.git'));
    const seen: boolean[] = [];
    await compactStorage(d, { onRepoDone: () => void seen.push(existsSync(join(d, 'snapshot.lock'))) });
    expect(seen).toEqual([false, false]);
  }, 30_000);

  const until = async (cond: () => boolean) => {
    for (const end = Date.now() + 20_000; !cond(); await new Promise((r) => setTimeout(r, 25))) if (Date.now() > end) throw new Error('waited too long');
  };

  /** Make git gc on this repo last: git prune starts a program that runs `body`, writes its pid to `started` and then hangs. */
  const slowGc = (gitDir: string, body = ''): string => {
    const started = join(home, 'gc-started');
    const script = join(home, 'slow.js');
    writeFileSync(script, `const fs = require('fs'); ${body}; fs.writeFileSync(${JSON.stringify(started)}, String(process.pid)); setTimeout(() => {}, 25000);`);
    const sh = (p: string) => `'${p.split(path.sep).join('/')}'`;
    execFileSync('git', [`--git-dir=${gitDir}`, 'config', 'gc.recentObjectsHook', `exec ${sh(process.execPath)} ${sh(script)}`]);
    return started;
  };

  test('Compact gives the lock back when a hook waits; the shadow repo stays usable', async () => {
    const d = mkStorage();
    const proj = join(home, 'proj');
    mkdirSync(proj);
    writeFileSync(join(proj, 'a.txt'), 'v0');
    const tree = (await snapshotAll(proj, d))!.tree!;
    const top = join(d, 'shadow.git');
    execFileSync('git', [`--git-dir=${top}`, 'hash-object', '-w', '--stdin'], { input: 'junk' });
    mkRepo(join(d, 'shadow-nested', 'a'.repeat(40) + '.git'));
    const lockFile = JSON.stringify(join(top, 'packed-refs.lock'));
    const warmLock = JSON.stringify(join(top, 'index.lock'));
    const started = slowGc(top, `fs.writeFileSync(${lockFile}, ''); fs.writeFileSync(${warmLock}, '')`);
    const run = compactStorage(d);
    await until(() => existsSync(started));
    const t0 = Date.now();
    const waited = await withSnapshotLock(d, async () => Date.now() - t0); // a hook's default wait: undefined after 5 s
    expect(waited).toBeDefined();
    // taskkill alone takes over a second on a busy Windows PC, so there only the hook's own limit counts.
    if (process.platform !== 'win32') expect(waited).toBeLessThan(2000);
    expect(await run).toEqual({ ok: true, repos: 0, failed: [], skipped: 2, stopped: 'locked' });
    // Nothing of the stopped gc is left, but index.lock is not gc's: a warm-up may hold it.
    expect(readdirSync(top).filter((f) => f === 'gc.pid' || f.endsWith('.lock'))).toEqual(['index.lock']);
    await fsp.rm(join(top, 'index.lock'));
    execFileSync('git', [`--git-dir=${top}`, 'config', '--unset', 'gc.recentObjectsHook']);
    execFileSync('git', [`--git-dir=${top}`, 'fsck', '--strict'], { stdio: 'pipe' });
    expect((await snapshotAll(proj, d))!.tree).toBe(tree);
    expect(await compactStorage(d)).toMatchObject({ ok: true, repos: 2, failed: [] });
    expect(readdirSync(d).filter((f) => f.startsWith('snapshot.lock'))).toEqual([]);
  }, 60_000);

  test('a gc over its time limit is stopped with every process it started, and leaves no lock files of its own', async () => {
    const d = mkStorage();
    const top = join(d, 'shadow.git');
    mkRepo(top);
    writeFileSync(join(top, 'other.lock'), ''); // was there before the gc: not ours to remove
    const started = slowGc(top);
    const run = compactStorage(d);
    await until(() => existsSync(started) && readFileSync(started, 'utf8') !== '');
    const pid = Number(readFileSync(started, 'utf8'));
    expect(() => process.kill(pid, 0)).not.toThrow();
    const real = Date.now.bind(Date);
    const t0 = real();
    vi.spyOn(Date, 'now').mockImplementation(() => real() + 61_000);
    expect(await run).toEqual({ ok: true, repos: 0, failed: [{ repo: 'shadow.git', message: 'timed out after 60 s' }], skipped: 0 });
    expect(real() - t0).toBeLessThan(15_000); // it was stopped; by itself it would go on for 25 s
    expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
    expect(readdirSync(top).filter((f) => f === 'gc.pid' || f.endsWith('.lock'))).toEqual(['other.lock']);
    expect(existsSync(join(d, 'snapshot.lock'))).toBe(false);
  }, 60_000);

  test('a waiting signal left by a killed hook does not stop Compact', async () => {
    const d = mkStorage();
    mkRepo(join(d, 'shadow.git'));
    const left = join(d, 'snapshot.lock.waiting');
    writeFileSync(left, '2147483646');
    utimesSync(left, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    expect(await compactStorage(d)).toEqual({ ok: true, repos: 1, failed: [], skipped: 0 });
  }, 30_000);

  test('a hook that already waits is let in before the next repo starts', async () => {
    const d = mkStorage();
    const sha = mkRepo(join(d, 'shadow.git'));
    writeFileSync(join(d, 'snapshot.lock.waiting'), String(process.pid));
    expect(await compactStorage(d)).toEqual({ ok: true, repos: 0, failed: [], skipped: 1, stopped: 'locked' });
    expect(hasObject(join(d, 'shadow.git'), sha)).toBe(true);
  }, 30_000);

  test('over the budget: remaining repos are skipped and counted', async () => {
    const d = mkStorage();
    mkRepo(join(d, 'shadow.git'));
    mkRepo(join(d, 'shadow-nested', 'a'.repeat(40) + '.git'));
    const r = await compactStorage(d, { deadline: Date.now() - 1 });
    expect(r).toEqual({ ok: true, repos: 0, failed: [], skipped: 2 });
  }, 30_000);
});

describe('formatRow', () => {
  const DAY = 86_400_000;
  const base = { id: 'abcdef0123456789', dir: '/s/abcdef0123456789', sizeBytes: 12.4 * 1048576, lastUsedAt: 0, pending: 0, missing: false, open: false, running: false, history: { turns: 0, restores: 0, bytes: 0 } };
  const now = 100 * DAY;
  test('path label, size with one decimal, last-used text, pending only when above 0', () => {
    const r = formatRow({ ...base, projectDir: '/p/app', lastUsedAt: now - 3 * DAY - 5, pending: 2 }, now);
    expect(r.label).toBe('/p/app');
    expect(r.description).toBe('12.4 MB · last used 3 days ago · 2 pending');
    expect(r.detail).toBe('/s/abcdef0123456789');
  });
  test('id label when the project is unknown; today and 1 day ago', () => {
    expect(formatRow(base, now).label).toBe('abcdef0123456789');
    expect(formatRow({ ...base, lastUsedAt: now - 1000 }, now).description).toContain('last used today');
    expect(formatRow({ ...base, lastUsedAt: now - DAY }, now).description).toContain('1 day ago');
  });
  test('missing, open and running tags; missing mentions an unmounted drive', () => {
    const r = formatRow({ ...base, projectDir: 'z:/gone', missing: true, open: true, running: true, lastUsedAt: now }, now);
    expect(r.description).toBe('12.4 MB · last used today · missing · open · running');
    expect(r.detail).toContain('drive that is not mounted');
    expect(formatRow({ ...base, lastUsedAt: now }, now).description).not.toMatch(/missing|open|running/);
  });
});
