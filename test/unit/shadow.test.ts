import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, promises as fsp, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import os from 'node:os';
import path, { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { captureBaseline } from '../../src/hook/capture';
import { runHook } from '../../src/hook/hook';
import { appendNotice, readNotices } from '../../src/hook/notices';
import { retryTransient } from '../../src/shared/retry';
import { childrenOf, spawnWarmWrapper, diffSinceSnapshot, findNestedRepos, scanNestedRepos, fillBaselinesFromSnapshot, newRepoBaselines, parseCatBatch, snapshot, snapshotAll, lockWanted, withSnapshotLock } from '../../src/hook/shadow';
import { readState, updateState, writeState } from '../../src/hook/state';
import { userSavesPath } from '../../src/hook/userSaves';
import { baselinePath, storageDirFor } from '../../src/shared/paths';
import type { BaselineRecord } from '../../src/shared/types';

// The creation-time probe: tests choose the answer (default reliable), so the hook never writes a probe file here.
const birth = vi.hoisted(() => ({ reliable: true, calls: 0 }));
vi.mock('../../src/hook/birthtime', () => ({
  birthtimeReliable: async () => {
    birth.calls++;
    return birth.reliable;
  },
}));

// Pass-through execFile; while inject.failForceAdd is set, `git add -f ...` runs a child that fails with stderr text.
const inject = vi.hoisted(() => ({ failForceAdd: false, failDiffOnce: false, hangAdd: false }));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const realExecFile = actual.execFile as unknown as (...a: unknown[]) => unknown;
  const execFile = (file: string, args: string[], options: unknown, cb: unknown) => {
    if (inject.failForceAdd && args.includes('add') && args.includes('-f')) {
      return realExecFile(process.execPath, ['-e', 'process.stderr.write("injected failure");process.exit(2)'], options, cb);
    }
    if (inject.hangAdd && args.includes('add') && args.includes('-A')) {
      return realExecFile(process.execPath, ['-e', 'setTimeout(()=>{},60000)'], options, cb); // killed by the call's own timeout
    }
    if (inject.failDiffOnce && args.includes('diff') && args.includes('--cached')) {
      inject.failDiffOnce = false;
      return realExecFile(process.execPath, ['-e', 'process.stderr.write("injected diff failure");process.exit(2)'], options, cb);
    }
    return realExecFile(file, args, options, cb);
  };
  return { ...actual, execFile };
});

function hasGit(): boolean {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}
const gitTest = (name: string, fn: () => Promise<void>) => (hasGit() ? test : test.skip)(name, fn, 60000);

let proj: string;
let home: string;
let storage: string;
let env: NodeJS.ProcessEnv;

beforeEach(async () => {
  birth.reliable = true;
  birth.calls = 0;
  proj = await fsp.mkdtemp(join(os.tmpdir(), 'cr-sproj-'));
  home = await fsp.mkdtemp(join(os.tmpdir(), 'cr-shome-'));
  env = { ...process.env, CLAUDE_REVIEW_HOME: home };
  storage = storageDirFor(proj, env);
});
afterEach(async () => {
  for (const d of [proj, home]) await fsp.rm(d, { recursive: true, force: true });
});

function write(rel: string, text: string | Buffer): void {
  const p = join(proj, rel);
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, text);
}
function baseline(rel: string): BaselineRecord | undefined {
  const p = baselinePath(storage, rel);
  return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : undefined;
}

describe('shadow snapshot', () => {
  gitTest('sed-style rewrite of tracked file gets baseline from snapshot', async () => {
    write('a.ts', 'foo\r\nline2\r\n');
    const sha = await snapshot(proj, storage);
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    write('a.ts', 'bar\r\nline2\r\n');
    expect(await fillBaselinesFromSnapshot(proj, storage, sha!, {}, {}, [])).toBe(1);
    const b = baseline('a.ts')!;
    expect(b.existed).toBe(true);
    expect(b.content).toBe('foo\r\nline2\r\n');
  });

  // Copying or moving a file over another one keeps its modified time, and files of one checkout share the second.
  const sameSecond = async (files: Record<string, string>, step = 0.05) => {
    const second = Math.floor(Date.now() / 1000) - 100;
    let i = 1;
    for (const [rel, text] of Object.entries(files)) {
      write(rel, text);
      const time = second + step * i++;
      await fsp.utimes(join(proj, rel), time, time);
    }
    await new Promise((r) => setTimeout(r, 1100)); // the index must be of a later second than the files were made in
  };

  test.skipIf(!hasGit()).each([['second', 0.05], ['exact time', 0]])('a file replaced by one of the same size and %s gets a copy', async (_, step) => {
    await sameSecond({ 'config.json': 'debug 0', 'config.prod.json': 'debug 1', 'b [1].txt': 'one', 'b.new': 'two', '.gitignore': '.env*', '.env': 'K=1', '.env.new': 'K=2' }, step);
    const sha = await snapshot(proj, storage);
    const { mtime } = await fsp.stat(join(proj, 'config.prod.json'));
    await fsp.copyFile(join(proj, 'config.prod.json'), join(proj, 'config.json'));
    await fsp.utimes(join(proj, 'config.json'), mtime, mtime); // as Windows does by itself
    await fsp.rename(join(proj, 'b.new'), join(proj, 'b [1].txt'));
    await fsp.rename(join(proj, '.env.new'), join(proj, '.env'));
    await fillBaselinesFromSnapshot(proj, storage, sha!, {}, {}, []);
    expect(baseline('config.json')?.content).toBe('debug 0');
    expect(baseline('b [1].txt')?.content).toBe('one');
    expect(baseline('.env')?.content).toBe('K=1');
    expect(baseline('config.prod.json')).toBeUndefined();
  }, 60000);

  gitTest("a file the user replaced between two prompts: the copy is the user's version", async () => {
    await sameSecond({ 'u.txt': 'user1', 'u2.txt': 'user2' });
    await snapshot(proj, storage);
    await fsp.rename(join(proj, 'u2.txt'), join(proj, 'u.txt'));
    const sha = await snapshot(proj, storage);
    write('u.txt', 'written by a command');
    await fillBaselinesFromSnapshot(proj, storage, sha!, {}, {}, []);
    expect(baseline('u.txt')?.content).toBe('user2');
  });

  gitTest('new file gets existed:false baseline', async () => {
    write('a.ts', 'x');
    const at = Date.now(); // the window start: a new file must be born after it (added-file guard)
    const sha = await snapshot(proj, storage);
    write('gen/new.ts', 'generated');
    expect(await fillBaselinesFromSnapshot(proj, storage, sha!, {}, {}, [], { truncated: false, at })).toBe(1);
    expect(baseline('gen/new.ts')!.existed).toBe(false);
  });

  gitTest('rm gives baseline with original content (deleted)', async () => {
    write('a.ts', 'keep me');
    const sha = await snapshot(proj, storage);
    await fsp.rm(join(proj, 'a.ts'));
    expect(await fillBaselinesFromSnapshot(proj, storage, sha!, {}, {}, [])).toBe(1);
    expect(baseline('a.ts')!.content).toBe('keep me');
  });

  gitTest('mv shows as a deletion only (the moved file keeps its birth time, so it is not added)', async () => {
    write('old.ts', 'same');
    const sha = await snapshot(proj, storage);
    await fsp.rename(join(proj, 'old.ts'), join(proj, 'new.ts'));
    expect(await fillBaselinesFromSnapshot(proj, storage, sha!, {}, {}, [])).toBe(1);
    expect(baseline('old.ts')!.existed).toBe(true);
    expect(baseline('new.ts')).toBeUndefined();
  });

  gitTest('existing PreToolUse baseline wins', async () => {
    write('a.ts', 'v0');
    const sha = await snapshot(proj, storage);
    await captureBaseline(proj, 'a.ts', env);
    write('a.ts', 'v1');
    expect(await fillBaselinesFromSnapshot(proj, storage, sha!, {}, {}, [])).toBe(0);
    expect(baseline('a.ts')!.content).toBe('v0');
  });

  gitTest('binary file baseline is base64 of raw bytes', async () => {
    const bin = Buffer.from([0, 1, 2, 255, 0, 10, 13]);
    write('b.bin', bin);
    const sha = await snapshot(proj, storage);
    write('b.bin', Buffer.from([9, 9, 0]));
    await fillBaselinesFromSnapshot(proj, storage, sha!, {}, {}, []);
    const b = baseline('b.bin')!;
    expect(b.isBinary).toBe(true);
    expect(Buffer.from(b.content, 'base64').equals(bin)).toBe(true);
  });

  gitTest('gitignored paths are ignored', async () => {
    write('.gitignore', 'node_modules/\n');
    write('node_modules/p/i.js', '1');
    write('a.ts', 'x');
    const sha = await snapshot(proj, storage);
    write('node_modules/p/i.js', '2');
    write('node_modules/p/j.js', '3');
    expect(await fillBaselinesFromSnapshot(proj, storage, sha!, {}, {}, [])).toBe(0);
  });

  gitTest('project .git is untouched', async () => {
    execFileSync('git', ['init', '-q'], { cwd: proj });
    write('a.ts', 'x');
    const before = readFileSync(join(proj, '.git', 'HEAD'), 'utf8');
    await snapshot(proj, storage);
    expect(existsSync(join(proj, '.git', 'index'))).toBe(false);
    expect(readFileSync(join(proj, '.git', 'HEAD'), 'utf8')).toBe(before);
  });

  test('git missing does not throw and returns undefined', async () => {
    write('a.ts', 'x');
    const logs: string[] = [];
    const sha = await snapshot(proj, storage, { gitPath: 'definitely-not-a-git-binary', log: (m) => logs.push(m) });
    expect(sha).toBeUndefined();
    expect(logs.length).toBe(1);
    expect(await fillBaselinesFromSnapshot(proj, storage, 'abc', { gitPath: 'definitely-not-a-git-binary' }, {}, [])).toBe(0);
  });

  gitTest('file cap skips snapshot', async () => {
    write('a.ts', '1');
    write('b.ts', '2');
    const logs: string[] = [];
    expect(await snapshot(proj, storage, { maxFiles: 1, log: (m) => logs.push(m) })).toBeUndefined();
    expect(logs.join()).toMatch(/files/);
  });
});

describe('gitignored single files', () => {
  gitTest('an ignored .env modified between snapshot and fill gets a baseline with the old content', async () => {
    write('.gitignore', '.env\n');
    write('.env', 'SECRET=1');
    const sha = await snapshot(proj, storage);
    write('.env', 'SECRET=2');
    expect(await fillBaselinesFromSnapshot(proj, storage, sha!, {}, {}, [])).toBe(1);
    expect(baseline('.env')).toMatchObject({ existed: true, content: 'SECRET=1' });
  });

  gitTest('a file inside ignored node_modules/ is not baselined and ls-files never lists its files', async () => {
    write('.gitignore', 'node_modules/\n');
    write('node_modules/p/i.js', '1');
    write('a.ts', 'x');
    const sha = await snapshot(proj, storage);
    write('node_modules/p/i.js', '2');
    expect(await fillBaselinesFromSnapshot(proj, storage, sha!, {}, {}, [])).toBe(0);
    expect(baseline('node_modules/p/i.js')).toBeUndefined();
    const listing = execFileSync(
      'git',
      [`--git-dir=${join(storage, 'shadow.git')}`, `--work-tree=${proj}`, 'ls-files', '-z', '-o', '-i', '--exclude-standard', '--directory'],
    ).toString('utf8').split('\0');
    expect(listing).toContain('node_modules/');
    expect(listing.some((f) => f.startsWith('node_modules/p'))).toBe(false);
  });

  gitTest('an ignored 2 MB file changed between snapshot and fill gets no baseline', async () => {
    write('.gitignore', 'big.bin\n');
    write('big.bin', Buffer.alloc(2 * 1024 * 1024, 1));
    const sha = await snapshot(proj, storage);
    write('big.bin', Buffer.alloc(2 * 1024 * 1024, 2));
    expect(await fillBaselinesFromSnapshot(proj, storage, sha!, {}, {}, [])).toBe(0);
    expect(baseline('big.bin')).toBeUndefined();
  });

  gitTest('an ignored file deleted between snapshot and fill gets a baseline with its old content', async () => {
    write('.gitignore', '.env\n');
    write('.env', 'SECRET=1');
    const sha = await snapshot(proj, storage);
    await fsp.rm(join(proj, '.env'));
    expect(await fillBaselinesFromSnapshot(proj, storage, sha!, {}, {}, [])).toBe(1);
    expect(baseline('.env')).toMatchObject({ existed: true, content: 'SECRET=1' });
  });

  gitTest('the cap is logged and the ignored files beyond it are not staged', async () => {
    write('.gitignore', '*.log\n');
    for (const f of ['x1.log', 'x2.log', 'x3.log']) write(f, f);
    const logs: string[] = [];
    const snap = await snapshotAll(proj, storage, { ignoredMaxFiles: 2, log: (m) => logs.push(m) });
    expect(logs.join('\n')).toContain('ignored files capped at 2');
    const staged = execFileSync('git', [`--git-dir=${join(storage, 'shadow.git')}`, 'ls-tree', '-r', '--name-only', snap!.tree!]).toString('utf8').split('\n').filter((f) => f.endsWith('.log'));
    expect(staged).toHaveLength(2);
  });

  gitTest('a failing ignored staging is logged and neither fails the snapshot nor stops tracked files', async () => {
    write('a.ts', 'a0');
    write('.gitignore', '.env\n');
    write('.env', 'SECRET=1');
    const logs: string[] = [];
    inject.failForceAdd = true;
    try {
      const snap = await snapshotAll(proj, storage, { log: (m) => logs.push(m) });
      expect(snap?.tree).toMatch(/^[0-9a-f]{40}$/);
      write('a.ts', 'a1');
      // the staging keeps failing at Stop too: only the tracked file gets a baseline
      expect(await fillBaselinesFromSnapshot(proj, storage, snap!.tree, { log: (m) => logs.push(m) }, snap!.nested, snap!.repos)).toBe(1);
    } finally {
      inject.failForceAdd = false;
    }
    expect(logs.join('\n')).toMatch(/ignored staging failed: .*injected failure/);
    expect(baseline('a.ts')).toMatchObject({ existed: true, content: 'a0' });
    expect(baseline('.env')).toBeUndefined();
  });

  gitTest('an ignored file inside an excluded child repo is not staged in the parent target', async () => {
    write('top.txt', 't0');
    mkdirSync(join(proj, 'sub'));
    execFileSync('git', ['init', '-q'], { cwd: join(proj, 'sub') });
    write('sub/.gitignore', 'secret.env\n');
    write('sub/a.txt', 'a');
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '-A'], { cwd: join(proj, 'sub') });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init'], { cwd: join(proj, 'sub') });
    write('sub/secret.env', 'S');
    const snap = await snapshotAll(proj, storage);
    expect(snap!.repos).toEqual(['sub']);
    const parentFiles = execFileSync('git', [`--git-dir=${join(storage, 'shadow.git')}`, 'ls-tree', '-r', '--name-only', snap!.tree!]).toString('utf8').split('\n');
    expect(parentFiles.some((f) => f.startsWith('sub/'))).toBe(false);
    // the child's own ignore rules still apply inside its own shadow repo
    const nestedGit = join(storage, 'shadow-nested', `${createHash('sha1').update('sub').digest('hex')}.git`);
    expect(execFileSync('git', [`--git-dir=${nestedGit}`, 'ls-tree', '-r', '--name-only', snap!.nested['sub']]).toString('utf8')).toContain('secret.env');
  });
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const shadowFiles = (tree: string) => execFileSync('git', [`--git-dir=${join(storage, 'shadow.git')}`, 'ls-tree', '-r', '--name-only', tree]).toString('utf8').split('\n').filter((f) => f.length > 0);

  gitTest('C1: ignored files beyond the cap are not reported as added at Post (nothing changed: 0 baselines)', async () => {
    write('.gitignore', '*.log\n');
    write('a.txt', 'x');
    for (let i = 0; i < 5; i++) write(`f${i}.log`, `log ${i}`);
    await sleep(2500); // the files are older than the window, beyond the birth-time slack
    const logs: string[] = [];
    const opts = { log: (m: string) => logs.push(m), ignoredMaxFiles: 2 };
    const snap = await snapshotAll(proj, storage, opts);
    const r = await diffSinceSnapshot(proj, storage, snap!, opts);
    expect(r.created).toBe(0);
    expect(existsSync(join(storage, 'baselines')) ? (await fsp.readdir(join(storage, 'baselines'))).length : 0).toBe(0);
    expect(logs.join('\n')).toContain('ignored files capped at 2');
    // the next Pre picks up the next batch, harmlessly
    const snap2 = await snapshotAll(proj, storage, opts);
    expect(shadowFiles(snap2!.tree!).filter((f) => f.endsWith('.log'))).toHaveLength(4);
  });

  gitTest('C1: the examined cap has its own log text and does not report pre-existing ignored files as added', async () => {
    write('.gitignore', '*.log\n');
    for (let i = 0; i < 5; i++) write(`f${i}.log`, `log ${i}`);
    await sleep(2500);
    const logs: string[] = [];
    const opts = { log: (m: string) => logs.push(m), ignoredMaxExamined: 2 };
    const snap = await snapshotAll(proj, storage, opts);
    expect(logs.join('\n')).toContain('ignored entries examined capped at 2 (2 staged)');
    expect(logs.join('\n')).not.toContain('ignored files capped at');
    expect(shadowFiles(snap!.tree!).filter((f) => f.endsWith('.log'))).toHaveLength(2);
    expect((await diffSinceSnapshot(proj, storage, snap!, opts)).created).toBe(0);
    for (let i = 0; i < 5; i++) expect(baseline(`f${i}.log`)).toBeUndefined();
  });

  gitTest('C1: an ignored 2 MB file truncated to 10 bytes in a call gets no existed:false baseline', async () => {
    write('.gitignore', '*.db\n');
    write('app.db', Buffer.alloc(2 * 1024 * 1024, 1));
    await sleep(2500);
    const snap = await snapshotAll(proj, storage);
    expect(shadowFiles(snap!.tree!)).not.toContain('app.db');
    writeFileSync(join(proj, 'app.db'), 'small now'); // truncates in place: same file, same birth time
    const logs: string[] = [];
    await diffSinceSnapshot(proj, storage, snap!, { log: (m) => logs.push(m) });
    expect(baseline('app.db')).toBeUndefined();
  });

  gitTest('C1: a new ignored .env created in a call still gets existed:false', async () => {
    write('.gitignore', '.env\n');
    write('a.txt', 'x');
    const snap = await snapshotAll(proj, storage);
    write('.env', 'SECRET=new');
    expect((await diffSinceSnapshot(proj, storage, snap!, {})).created).toBe(1);
    expect(baseline('.env')).toMatchObject({ existed: false });
  });

  gitTest('I3: an ignored file staged small, grown past 1 MB and then changed in a call gets no baseline and leaves the tree', async () => {
    write('.gitignore', '*.log\n');
    write('server.log', '10 bytes..');
    const first = await snapshotAll(proj, storage);
    expect(shadowFiles(first!.tree!)).toContain('server.log');
    write('server.log', Buffer.alloc(2 * 1024 * 1024, 1)); // grows between calls
    const snap = await snapshotAll(proj, storage);
    expect(shadowFiles(snap!.tree!)).not.toContain('server.log');
    write('server.log', Buffer.alloc(2 * 1024 * 1024 + 10, 2)); // changed in the call
    expect((await diffSinceSnapshot(proj, storage, snap!, {})).created).toBe(0);
    expect(baseline('server.log')).toBeUndefined();
  });

  gitTest('I3: an ignored file staged small that grows past 1 MB during the call gets no baseline (the unstage is not a deletion)', async () => {
    write('.gitignore', '*.log\n');
    write('server.log', 'small');
    const snap = await snapshotAll(proj, storage);
    expect(shadowFiles(snap!.tree!)).toContain('server.log');
    write('server.log', Buffer.alloc(2 * 1024 * 1024, 1));
    const logs: string[] = [];
    expect((await diffSinceSnapshot(proj, storage, snap!, { log: (m) => logs.push(m) })).created).toBe(0);
    expect(baseline('server.log')).toBeUndefined();
    expect(logs.join('\n')).toMatch(/unstaged 1 ignored file/);
    const after = await snapshotAll(proj, storage);
    expect(shadowFiles(after!.tree!)).not.toContain('server.log');
  });
});

describe('shadow robustness', () => {
  gitTest('nested repo without a commit does not break snapshot or fill', async () => {
    write('a.ts', 'x');
    execFileSync('git', ['init', '-q', join(proj, 'sub')]);
    write('sub/f.txt', 'inner');
    const snap = await snapshotAll(proj, storage);
    const sha = snap?.tree;
    expect(sha).toBeDefined();
    write('a.ts', 'y');
    write('sub/f.txt', 'inner2');
    expect(await fillBaselinesFromSnapshot(proj, storage, sha!, {}, {}, snap!.repos)).toBe(1);
    expect(baseline('a.ts')!.content).toBe('x');
    expect(baseline('sub')).toBeUndefined();
    // a later snapshot still works
    expect(await snapshot(proj, storage)).toBeDefined();
  });

  gitTest('inherited GIT_* variables never reach the shadow git', async () => {
    write('a.ts', 'x');
    const saved = { ...process.env };
    process.env.GIT_INDEX_FILE = join(proj, 'poison-index');
    process.env.GIT_DIR = join(proj, 'poison-dir');
    process.env.GIT_WORK_TREE = join(proj, 'elsewhere');
    try {
      expect(await snapshot(proj, storage)).toBeDefined();
    } finally {
      for (const k of ['GIT_INDEX_FILE', 'GIT_DIR', 'GIT_WORK_TREE']) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
    expect(existsSync(join(proj, 'poison-index'))).toBe(false);
  });

  gitTest('stale index.lock is removed, fresh one is kept', async () => {
    write('a.ts', 'x');
    expect(await snapshot(proj, storage)).toBeDefined();
    const lock = join(storage, 'shadow.git', 'index.lock');
    writeFileSync(lock, '');
    const old = new Date(Date.now() - 10 * 60 * 1000);
    await fsp.utimes(lock, old, old);
    expect(await snapshot(proj, storage)).toBeDefined();
    expect(existsSync(lock)).toBe(false);
  });

  gitTest('an unusable entry does not abort the rest of the fill', async () => {
    write('a.ts', 'a0');
    write('b.ts', 'b0');
    const sha = await snapshot(proj, storage);
    write('a.ts', 'a1');
    write('b.ts', 'b1');
    // a directory squatting on a.ts's baseline path: that entry is skipped, b.ts still filled
    mkdirSync(baselinePath(storage, 'a.ts'), { recursive: true });
    const logs: string[] = [];
    expect(await fillBaselinesFromSnapshot(proj, storage, sha!, { log: (m) => logs.push(m) }, {}, [])).toBe(1);
    expect(baseline('b.ts')!.content).toBe('b0');
  });

  gitTest('many modified files are filled via batched reads', async () => {
    for (let i = 0; i < 40; i++) write(`d/f${i}.ts`, `v0-${i}`);
    const sha = await snapshot(proj, storage);
    for (let i = 0; i < 40; i++) write(`d/f${i}.ts`, `v1-${i}`);
    expect(await fillBaselinesFromSnapshot(proj, storage, sha!, {}, {}, [])).toBe(40);
    expect(baseline('d/f7.ts')!.content).toBe('v0-7');
  });

  test('git missing is logged once, then skipped for the TTL', async () => {
    write('a.ts', 'x');
    const logs: string[] = [];
    const o = { gitPath: 'definitely-not-a-git-binary', log: (m: string) => logs.push(m) };
    expect(await snapshot(proj, storage, o)).toBeUndefined();
    expect(await snapshot(proj, storage, o)).toBeUndefined();
    expect(logs).toHaveLength(1);
    expect(existsSync(join(storage, 'shadow-skip.json'))).toBe(true);
  });

  gitTest('cap skip is logged once, then skipped without re-walking', async () => {
    write('a.ts', '1');
    write('b.ts', '2');
    const logs: string[] = [];
    const o = { maxFiles: 1, log: (m: string) => logs.push(m) };
    expect(await snapshot(proj, storage, o)).toBeUndefined();
    expect(await snapshot(proj, storage, o)).toBeUndefined();
    expect(logs).toHaveLength(1);
  });
});

describe('time budgets, lock, parser', () => {
  gitTest('exhausted snapshot budget gives up quickly without throwing', async () => {
    write('a.ts', 'x');
    const logs: string[] = [];
    const t0 = Date.now();
    expect(await snapshot(proj, storage, { snapshotBudgetMs: -1, log: (m) => logs.push(m) })).toBeUndefined();
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(logs.join()).toMatch(/budget/);
  });

  gitTest('exhausted fill budget does no git work and returns 0', async () => {
    write('a.ts', 'x');
    const sha = await snapshot(proj, storage);
    write('a.ts', 'y');
    const logs: string[] = [];
    const t0 = Date.now();
    expect(await fillBaselinesFromSnapshot(proj, storage, sha!, { fillBudgetMs: -1, log: (m) => logs.push(m) }, {}, [])).toBe(0);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(baseline('a.ts')).toBeUndefined();
  });

  test('parseCatBatch skips unknown headers and keeps later blobs', () => {
    const buf = Buffer.concat([
      Buffer.from('aaa ambiguous\n'),
      Buffer.from('bbb missing\n'),
      Buffer.from('ccc blob 3\nxyz\n'),
      Buffer.from('ddd blob 2\nhi\n'),
    ]);
    const logs: string[] = [];
    const m = parseCatBatch(buf, ['aaa', 'bbb', 'ccc', 'ddd'], (x) => logs.push(x));
    expect([...m.keys()]).toEqual(['ccc', 'ddd']);
    expect(m.get('ccc')!.toString()).toBe('xyz');
    expect(m.get('ddd')!.toString()).toBe('hi');
    expect(logs.length).toBe(2);
  });

  test('parseCatBatch stops on a truncated body', () => {
    const m = parseCatBatch(Buffer.from('aaa blob 10\nabc'), ['aaa', 'bbb']);
    expect(m.size).toBe(0);
  });

  test('withSnapshotLock serialises callers and recovers a stale lock', async () => {
    const order: string[] = [];
    const run = (n: string) =>
      withSnapshotLock(storage, async () => {
        order.push(`${n}-in`);
        await new Promise((r) => setTimeout(r, 150));
        order.push(`${n}-out`);
      });
    await Promise.all([run('a'), run('b')]);
    expect(order[1]).toMatch(/-out$/);
    expect(order[0].slice(0, 1)).toBe(order[1].slice(0, 1));
    // stale lock
    const lock = join(storage, 'snapshot.lock');
    writeFileSync(lock, '');
    const old = new Date(Date.now() - 5 * 60 * 1000);
    await fsp.utimes(lock, old, old);
    expect(await withSnapshotLock(storage, async () => 'ok')).toBe('ok');
    // fresh lock held: gives up after the wait
    writeFileSync(lock, '');
    expect(await withSnapshotLock(storage, async () => 'ok', 300)).toBeUndefined();
  });

  test('withSnapshotLock waits (no busy loop) when the lock cannot be inspected', async () => {
    const lock = join(storage, 'snapshot.lock');
    mkdirSync(storage, { recursive: true });
    writeFileSync(lock, '');
    const stat = vi.spyOn(fsp, 'stat').mockRejectedValue(Object.assign(new Error('busy'), { code: 'EBUSY' }));
    try {
      const t0 = Date.now();
      expect(await withSnapshotLock(storage, async () => 'ok', 300)).toBeUndefined();
      expect(Date.now() - t0).toBeGreaterThanOrEqual(250);
      expect(stat.mock.calls.length).toBeLessThan(10);
    } finally {
      stat.mockRestore();
      rmSync(lock, { force: true });
    }
  });
});

describe('hook integration', () => {
  const firstWindow = async (dir: string) => Object.values((await readState(dir)).calls ?? {}).sort((a, b) => a.startedAt - b.startedAt)[0];
  const ev = (event: string, tool?: string, e: NodeJS.ProcessEnv = env) =>
    runHook(['--claude-review', event], JSON.stringify(tool ? { tool_name: tool, tool_input: { command: 'sed -i s/a/b/ a.ts' } } : {}), {
      ...e,
      CLAUDE_PROJECT_DIR: proj,
    });

  gitTest('snapshot is lazy: each Bash PreToolUse opens its own window, Stop closes them oldest first and unlocks', async () => {
    write('a.ts', 'foo');
    await ev('UserPromptSubmit');
    expect((await readState(storage)).snapshot).toBeUndefined();
    expect(existsSync(join(storage, 'shadow.git'))).toBe(false);
    await ev('PreToolUse', 'Bash');
    const st = await readState(storage);
    expect(st.running).toBe(true);
    expect(st.snapshot).toBeUndefined(); // no turn-level snapshot any more
    const w1 = await firstWindow(storage);
    expect(w1.tree).toMatch(/^[0-9a-f]{40}$/);
    write('a.ts', 'bar');
    await ev('PreToolUse', 'Bash'); // a second window; the first stays as it was
    expect(Object.keys((await readState(storage)).calls!)).toHaveLength(2);
    expect((await firstWindow(storage)).tree).toBe(w1.tree);
    expect(baseline('a.ts')).toBeUndefined(); // Bash PreToolUse creates no per-file baseline
    await ev('Stop');
    expect((await readState(storage)).running).toBe(false);
    expect(baseline('a.ts')!.content).toBe('foo');
  });

  gitTest('parallel Bash PreToolUse calls each get a window; the oldest decides the baseline', async () => {
    write('a.ts', 'foo');
    await ev('UserPromptSubmit');
    const first = ev('PreToolUse', 'Bash');
    const second = ev('PreToolUse', 'Bash');
    const third = ev('PreToolUse', 'Bash');
    await Promise.all([first, second, third]);
    expect(Object.keys((await readState(storage)).calls!)).toHaveLength(3);
    expect((await firstWindow(storage)).tree).toMatch(/^[0-9a-f]{40}$/);
    write('a.ts', 'bar');
    await ev('PreToolUse', 'Bash');
    await ev('Stop');
    expect(baseline('a.ts')!.content).toBe('foo');
  });

  gitTest('Stop unlocks before optional gc runs', async () => {
    write('a.ts', 'foo');
    await ev('UserPromptSubmit');
    await ev('PreToolUse', 'Bash');
    write('a.ts', 'bar');
    await ev('Stop');
    expect((await readState(storage)).running).toBe(false);
    expect(existsSync(join(storage, 'shadow-gc.stamp'))).toBe(true);
  });

  gitTest('a new prompt clears the previous snapshot', async () => {
    write('a.ts', 'foo');
    await ev('UserPromptSubmit');
    await ev('PreToolUse', 'Bash');
    expect((await readState(storage)).calls).toBeDefined();
    await ev('UserPromptSubmit'); // Stop never ran
    expect((await readState(storage)).calls).toBeUndefined();
  });

  gitTest('Stop without a snapshot does nothing for Bash', async () => {
    write('a.ts', 'foo');
    await ev('UserPromptSubmit');
    write('a.ts', 'bar');
    await ev('Stop');
    expect(baseline('a.ts')).toBeUndefined();
    expect((await readState(storage)).running).toBe(false);
  });

  gitTest('Bash outside a running turn takes no snapshot', async () => {
    write('a.ts', 'foo');
    await ev('PreToolUse', 'Bash');
    expect((await readState(storage)).calls).toBeUndefined();
  });

  gitTest('Stop still unlocks when fill fails', async () => {
    write('a.ts', 'foo');
    await ev('UserPromptSubmit');
    await ev('PreToolUse', 'Bash');
    await fsp.rm(join(storage, 'shadow.git'), { recursive: true, force: true });
    await ev('Stop');
    expect((await readState(storage)).running).toBe(false);
  });

  gitTest('config trackBash:false disables snapshot', async () => {
    write('a.ts', 'foo');
    await fsp.mkdir(storage, { recursive: true });
    writeFileSync(join(storage, 'config.json'), JSON.stringify({ trackBash: false }));
    await ev('UserPromptSubmit');
    await ev('PreToolUse', 'Bash');
    expect((await readState(storage)).calls).toBeUndefined();
    expect(existsSync(join(storage, 'shadow.git'))).toBe(false);
  });

  gitTest('hook.log gets the git-missing message before runHook returns', async () => {
    write('a.ts', 'foo');
    await ev('UserPromptSubmit');
    const saved = { ...process.env };
    for (const k of Object.keys(process.env)) if (k.toUpperCase() === 'PATH') process.env[k] = '';
    try {
      await ev('PreToolUse', 'Bash');
    } finally {
      for (const k of Object.keys(saved)) if (k.toUpperCase() === 'PATH') process.env[k] = saved[k];
    }
    expect(readFileSync(join(storage, 'hook.log'), 'utf8')).toMatch(/git not found/);
  });
});

describe('nested git repos under a non-repo folder', () => {
  const BE = 'demo-backend';
  const FE = 'demo-frontend';
  const gitIn = (rel: string, ...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: join(proj, rel), stdio: 'ignore' });
  function initRepo(rel: string, files: Record<string, string>): void {
    mkdirSync(join(proj, rel), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: join(proj, rel) });
    for (const [f, t] of Object.entries(files)) write(`${rel}/${f}`, t);
    gitIn(rel, 'add', '-A');
    gitIn(rel, 'commit', '-q', '-m', 'init');
  }
  function setup(): void {
    write('demo-workspace/readme.txt', 'top');
    initRepo(`demo-workspace/${BE}`, { '.gitignore': 'bin/\n', 'src/a.cs': 'a0', 'bin/old.dll': 'x' });
    initRepo(`demo-workspace/${FE}`, { 'src/app.ts': 'f0' });
  }
  const NP = 'demo-workspace';
  const firstWindowOf = async (dir: string) => Object.values((await readState(dir)).calls ?? {})[0];
  const hookEv = (event: string, tool?: string) =>
    runHook(['--claude-review', event], JSON.stringify(tool ? { tool_name: tool, tool_input: { command: 'x' } } : {}), {
      ...env,
      CLAUDE_PROJECT_DIR: join(proj, NP),
    });

  gitTest('Bash changes inside nested repos get prefixed baselines; ignored files are skipped', async () => {
    setup();
    const root = join(proj, NP);
    const st = storageDirFor(root, env);
    await hookEv('UserPromptSubmit');
    await hookEv('PreToolUse', 'Bash');
    const state = await firstWindowOf(st);
    expect(state.tree).toMatch(/^[0-9a-f]{40}$/);
    expect(Object.keys(state.nested).sort()).toEqual([BE, FE]);
    // what a shell command might do
    write(`${NP}/${BE}/src/a.cs`, 'a1');
    write(`${NP}/${BE}/src/new.cs`, 'new');
    write(`${NP}/${BE}/bin/fresh.dll`, 'ignored');
    write(`${NP}/${FE}/src/app.ts`, 'f1');
    write(`${NP}/${FE}/dist/out.js`, 'built');
    write(`${NP}/readme.txt`, 'top2');
    await hookEv('Stop');
    const b = (rel: string): BaselineRecord | undefined => {
      const p = baselinePath(st, rel);
      return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : undefined;
    };
    expect(b(`${BE}/src/a.cs`)).toMatchObject({ existed: true, content: 'a0', relPath: `${BE}/src/a.cs` });
    expect(b(`${BE}/src/new.cs`)).toMatchObject({ existed: false });
    expect(b(`${BE}/bin/fresh.dll`)).toBeUndefined();
    expect(b(`${FE}/src/app.ts`)).toMatchObject({ existed: true, content: 'f0' });
    expect(b('readme.txt')).toMatchObject({ existed: true, content: 'top' });
    expect(b(BE)).toBeUndefined(); // no gitlink baseline
    expect((await readState(st)).running).toBe(false);
    expect((await readState(st)).nestedSnapshots).toBeUndefined();
  });

  gitTest('the project .git of nested repos is untouched', async () => {
    setup();
    const root = join(proj, NP);
    const head = readFileSync(join(root, BE, '.git', 'HEAD'), 'utf8');
    await snapshotAll(root, storageDirFor(root, env));
    expect(existsSync(join(root, BE, '.git', 'index.lock'))).toBe(false);
    expect(readFileSync(join(root, BE, '.git', 'HEAD'), 'utf8')).toBe(head);
    expect(execFileSync('git', ['status', '--porcelain'], { cwd: join(root, BE) }).toString()).toBe('');
  });

  gitTest('outer folder holding a repo with commits no longer fails the snapshot', async () => {
    write('top.txt', 't0');
    initRepo('claude-review', { 'a.ts': 'a0' });
    const logs: string[] = [];
    const snap = await snapshotAll(proj, storage, { log: (m) => logs.push(m) });
    expect(snap?.tree).toMatch(/^[0-9a-f]{40}$/);
    expect(Object.keys(snap!.nested)).toEqual(['claude-review']);
    expect(logs.join('\n')).not.toMatch(/unpopulated|error|failed/);
    write('top.txt', 't1');
    write('claude-review/a.ts', 'a1');
    expect(await fillBaselinesFromSnapshot(proj, storage, snap!.tree, {}, snap!.nested, snap!.repos)).toBe(2);
    expect(baseline('top.txt')!.content).toBe('t0');
    expect(baseline('claude-review/a.ts')!.content).toBe('a0');
  });

  gitTest('a nested repo that cannot be snapshotted does not stop the others or the top level', async () => {
    setup();
    const root = join(proj, NP);
    const st = storageDirFor(root, env);
    // a file where the first nested repo's shadow dir must go makes its init fail
    const bad = join(st, 'shadow-nested', `${createHash('sha1').update(BE).digest('hex')}.git`);
    mkdirSync(path.dirname(bad), { recursive: true });
    writeFileSync(bad, 'not a dir');
    const logs: string[] = [];
    const snap = await snapshotAll(root, st, { log: (m) => logs.push(m) });
    expect(snap?.tree).toBeDefined();
    expect(Object.keys(snap!.nested)).toEqual([FE]);
    expect(logs.join('\n')).toContain(`nested snapshot failed (${BE})`);
  });

  gitTest('old state.json without nestedSnapshots still reads; new field round-trips', async () => {
    mkdirSync(storage, { recursive: true });
    writeFileSync(join(storage, 'state.json'), JSON.stringify({ running: true, updatedAt: 'x', snapshot: 'abc' }));
    expect(await readState(storage)).toMatchObject({ running: true, snapshot: 'abc' });
    expect((await readState(storage)).nestedSnapshots).toBeUndefined();
    await writeState(storage, true, 'abc', undefined, undefined, { 'a/b': 'def' });
    expect((await readState(storage)).nestedSnapshots).toEqual({ 'a/b': 'def' });
  });

  gitTest('findNestedRepos skips heavy dirs, descends into repos, is depth bounded', async () => {
    initRepo('one', { 'x.txt': '1' });
    initRepo('one/inner', { 'y.txt': '1' });
    mkdirSync(join(proj, 'node_modules', 'pkg', '.git'), { recursive: true });
    mkdirSync(join(proj, 'a', 'b', 'c', '.git'), { recursive: true });
    mkdirSync(join(proj, 'a', 'b', 'c', 'd', 'e', '.git'), { recursive: true });
    mkdirSync(join(proj, 'gitfile'), { recursive: true });
    write('gitfile/.git', 'gitdir: elsewhere');
    expect(await findNestedRepos(proj)).toEqual(['a/b/c', 'gitfile', 'one', 'one/inner']);
  });

  gitTest('childrenOf returns repos strictly below a target, relative to it', async () => {
    const repos = ['a', 'a/lib', 'a/lib/deep', 'ab', 'b'];
    expect(childrenOf(repos, '')).toEqual(repos);
    expect(childrenOf(repos, 'a')).toEqual(['lib', 'lib/deep']);
    expect(childrenOf(repos, 'a/lib')).toEqual(['deep']);
    expect(childrenOf(repos, 'b')).toEqual([]);
  });

  gitTest('nested-of-nested: change in a/lib is baselined under a/lib/x; the a target excludes lib', async () => {
    write('top.txt', 't0');
    initRepo('a', { 'own.txt': 'o0' });
    initRepo('a/lib', { 'x': 'x0' });
    const snap = await snapshotAll(proj, storage);
    expect(snap?.repos).toEqual(['a', 'a/lib']);
    expect(Object.keys(snap!.nested).sort()).toEqual(['a', 'a/lib']);
    const exclude = readFileSync(join(storage, 'shadow-nested', `${createHash('sha1').update('a').digest('hex')}.git`, 'info', 'exclude'), 'utf8');
    expect(exclude).toContain('/lib/');
    write('a/lib/x', 'x1');
    write('a/own.txt', 'o1');
    const logs: string[] = [];
    expect(await fillBaselinesFromSnapshot(proj, storage, snap!.tree, { log: (m) => logs.push(m) }, snap!.nested, snap!.repos)).toBe(2);
    expect(baseline('a/lib/x')).toMatchObject({ existed: true, content: 'x0' });
    expect(baseline('a/own.txt')).toMatchObject({ existed: true, content: 'o0' });
    expect(baseline('a/lib')).toBeUndefined();
    expect(logs.join('\n')).not.toMatch(/commit checked out|error/);
  });

  gitTest('a repo created after the snapshot gets existed:false baselines for its files', async () => {
    write('top.txt', 't0');
    const snap = await snapshotAll(proj, storage);
    expect(snap?.repos).toEqual([]);
    mkdirSync(join(proj, 'fresh'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: join(proj, 'fresh') });
    for (const f of ['a.txt', 'b.txt', 'sub/c.txt']) write(`fresh/${f}`, f);
    expect(await fillBaselinesFromSnapshot(proj, storage, snap!.tree, {}, snap!.nested, snap!.repos, snap!.scan)).toBe(3);
    for (const f of ['a.txt', 'b.txt', 'sub/c.txt']) expect(baseline(`fresh/${f}`)).toMatchObject({ existed: false });
    // known repos are left alone; existing baselines win
    expect(await newRepoBaselines(proj, storage, ['fresh'], {})).toBe(0);
    expect(await newRepoBaselines(proj, storage, [], {})).toBe(0);
  });

  gitTest('C2: git init in an existing folder keeps its files as existed:true (old content), only the new file is added', async () => {
    write('top.txt', 't0');
    write('scratch/changed.txt', 'c0');
    write('scratch/same.txt', 's0');
    write('scratch/gone.txt', 'g0');
    const snap = await snapshotAll(proj, storage);
    execFileSync('git', ['init', '-q'], { cwd: join(proj, 'scratch') });
    gitIn('scratch', 'commit', '-q', '--allow-empty', '-m', 'x');
    write('scratch/changed.txt', 'c1');
    rmSync(join(proj, 'scratch', 'gone.txt'));
    write('scratch/new.txt', 'n');
    await diffSinceSnapshot(proj, storage, snap!, {});
    expect(baseline('scratch/changed.txt')).toMatchObject({ existed: true, content: 'c0' });
    expect(baseline('scratch/gone.txt')).toMatchObject({ existed: true, content: 'g0' });
    expect(baseline('scratch/same.txt')).toBeUndefined();
    expect(baseline('scratch/new.txt')).toMatchObject({ existed: false });
    expect(baseline('top.txt')).toBeUndefined();
  });

  gitTest('C2: the reviewer repro (git init in a folder, nothing else) creates no baseline', async () => {
    write('a.txt', 'x');
    write('scratch/notes.txt', 'user notes');
    const snap = await snapshotAll(proj, storage);
    execFileSync('git', ['init', '-q'], { cwd: join(proj, 'scratch') });
    expect((await diffSinceSnapshot(proj, storage, snap!, {})).created).toBe(0);
    expect(baseline('scratch/notes.txt')).toBeUndefined();
  });

  gitTest('C2: git init in an existing folder inside a known nested repo; the known repo excludes the new one', async () => {
    initRepo('a', { 'own.txt': 'o0', 'scratch/old.txt': 'x0', 'scratch/same.txt': 's0' });
    const snap = await snapshotAll(proj, storage);
    expect(snap!.repos).toEqual(['a']);
    execFileSync('git', ['init', '-q'], { cwd: join(proj, 'a', 'scratch') });
    write('a/scratch/old.txt', 'x1');
    write('a/scratch/new.txt', 'n');
    const logs: string[] = [];
    await diffSinceSnapshot(proj, storage, snap!, { log: (m) => logs.push(m) });
    expect(baseline('a/scratch/old.txt')).toMatchObject({ existed: true, content: 'x0' });
    expect(baseline('a/scratch/same.txt')).toBeUndefined();
    expect(baseline('a/scratch/new.txt')).toMatchObject({ existed: false });
    expect(baseline('a/own.txt')).toBeUndefined();
    expect(baseline('a/scratch')).toBeUndefined();
    const exclude = readFileSync(join(storage, 'shadow-nested', `${createHash('sha1').update('a').digest('hex')}.git`, 'info', 'exclude'), 'utf8');
    expect(exclude).toContain('/scratch/');
    expect(logs.join('\n')).not.toMatch(/commit checked out/);
  });

  gitTest('C2: without a parent tree, files of a repo made in an existing folder are not marked as added', async () => {
    write('scratch/old.txt', 'o');
    await new Promise((r) => setTimeout(r, 2500));
    const snap = await snapshotAll(proj, storage);
    execFileSync('git', ['init', '-q'], { cwd: join(proj, 'scratch') });
    write('scratch/new.txt', 'n');
    const logs: string[] = [];
    expect(await newRepoBaselines(proj, storage, [], { log: (m) => logs.push(m) }, snap!.scan)).toBe(0);
    expect(baseline('scratch/old.txt')).toBeUndefined();
    expect(baseline('scratch/new.txt')).toBeUndefined(); // nobody can tell it from a file that `sed -i` replaced
    expect(logs.join('\n')).toContain('new repo scratch: 2 file(s) older than the window');
    expect(logs.join('\n')).toContain('skipped add (not in the snapshot, but may have existed): scratch/old.txt');
  });

  gitTest('newRepoBaselines logs and skips a new repo over the file cap', async () => {
    for (let i = 0; i < 5; i++) write(`big/f${i}.txt`, 'x');
    execFileSync('git', ['init', '-q'], { cwd: join(proj, 'big') });
    const logs: string[] = [];
    expect(await newRepoBaselines(proj, storage, [], { maxFiles: 3, log: (m) => logs.push(m) })).toBe(0);
    expect(logs.join('\n')).toContain('new repo big: 5 files exceeds cap');
    expect(baseline('big/f0.txt')).toBeUndefined();
  });

  gitTest('no nested repos at snapshot: state keeps an empty list and Stop baselines a repo created mid-turn', async () => {
    const root = join(proj, NP);
    const st = storageDirFor(root, env);
    write(`${NP}/readme.txt`, 'top');
    await hookEv('UserPromptSubmit');
    await hookEv('PreToolUse', 'Bash');
    expect((await firstWindowOf(st)).repos).toEqual([]);
    initRepo(`${NP}/Born`, { 'a.txt': 'a', 'b.txt': 'b' });
    await hookEv('Stop');
    for (const f of ['a.txt', 'b.txt']) expect(JSON.parse(readFileSync(baselinePath(st, `Born/${f}`), 'utf8'))).toMatchObject({ existed: false });
  });

  gitTest('scanNestedRepos is breadth first: sibling repos are found before one repo\'s internals use the cap', async () => {
    initRepo('r1', { 'f.txt': '1' });
    initRepo('r2', { 'f.txt': '1' });
    for (let i = 0; i < 10; i++) mkdirSync(join(proj, 'r1', 'src', `s${i}`), { recursive: true });
    const { repos, truncated } = await scanNestedRepos(proj, undefined, undefined, 5);
    expect(repos).toEqual(['r1', 'r2']);
    expect(truncated).toBe(true);
  });

  gitTest('a truncated snapshot-time scan: a repo it missed is not mistaken for a new one at Stop', async () => {
    for (let i = 1; i <= 4; i++) mkdirSync(join(proj, `a${i}`));
    initRepo('zrepo', { 'f.txt': 'real' });
    const snap = await snapshotAll(proj, storage, { maxScanDirs: 2 });
    expect(snap?.scan.truncated).toBe(true);
    expect(snap!.repos).not.toContain('zrepo');
    expect(await fillBaselinesFromSnapshot(proj, storage, snap!.tree, {}, snap!.nested, snap!.repos, snap!.scan)).toBe(0);
    expect(baseline('zrepo/f.txt')).toBeUndefined();
  });

  gitTest('a repo older than the snapshot is not new even when the stored list lacks it', async () => {
    initRepo('old', { 'f.txt': 'real' });
    await new Promise((r) => setTimeout(r, 2500));
    const snap = await snapshotAll(proj, storage);
    expect(await newRepoBaselines(proj, storage, [], {}, { truncated: false, at: snap!.scan.at })).toBe(0);
    expect(baseline('old/f.txt')).toBeUndefined();
  });

  gitTest('a nested repo whose snapshot failed (but is in repos) gets no new-repo baselines', async () => {
    setup();
    const root = join(proj, NP);
    const st = storageDirFor(root, env);
    const bad = join(st, 'shadow-nested', `${createHash('sha1').update(BE).digest('hex')}.git`);
    mkdirSync(path.dirname(bad), { recursive: true });
    writeFileSync(bad, 'not a dir');
    const snap = await snapshotAll(root, st);
    expect(Object.keys(snap!.nested)).toEqual([FE]);
    expect(snap!.repos).toEqual([BE, FE]);
    expect(await fillBaselinesFromSnapshot(root, st, snap!.tree, {}, snap!.nested, snap!.repos, snap!.scan)).toBe(0);
    expect(existsSync(baselinePath(st, `${BE}/src/a.cs`))).toBe(false);
  });

  gitTest('Stop on a 0.3.1-shaped state (snapshot, no nestedRepos) excludes the nested repo from the top level', async () => {
    setup();
    const root = join(proj, NP);
    const st = storageDirFor(root, env);
    await hookEv('UserPromptSubmit');
    await hookEv('PreToolUse', 'Bash');
    const state = await firstWindowOf(st);
    // what 0.3.1 wrote: only the top-level snapshot (taken with the nested repos excluded), no windows
    await writeState(st, true, state.tree, undefined, undefined, state.nested);
    expect((await readState(st)).nestedRepos).toBeUndefined();
    write(`${NP}/readme.txt`, 'top2');
    write(`${NP}/${BE}/src/a.cs`, 'a1');
    const log = join(st, 'hook.log');
    await hookEv('Stop');
    expect(JSON.parse(readFileSync(baselinePath(st, 'readme.txt'), 'utf8'))).toMatchObject({ existed: true, content: 'top' });
    const text = existsSync(log) ? readFileSync(log, 'utf8') : '';
    expect(text).not.toMatch(/commit checked out|stop fill error|fill error/);
    expect(existsSync(baselinePath(st, BE))).toBe(false);
    expect(JSON.parse(readFileSync(baselinePath(st, `${BE}/src/a.cs`), 'utf8'))).toMatchObject({ existed: true, content: 'a0' });
    expect((await readState(st)).running).toBe(false);
  });

  gitTest('a top level that cannot be snapshotted still lets nested repos be snapshotted and filled', async () => {
    setup();
    for (let i = 0; i < 12; i++) write(`${NP}/loose${i}.txt`, 'x'); // top level over the cap, nested repos under it
    const root = join(proj, NP);
    const st = storageDirFor(root, env);
    const snap = await snapshotAll(root, st, { maxFiles: 8 });
    expect(snap?.tree).toBeUndefined();
    expect(Object.keys(snap!.nested).sort()).toEqual([BE, FE]);
    expect(snap!.repos).toEqual([BE, FE]);
    write(`${NP}/${BE}/src/a.cs`, 'a1');
    expect(await fillBaselinesFromSnapshot(root, st, undefined, {}, snap!.nested, snap!.repos)).toBe(1);
    const p = baselinePath(st, `${BE}/src/a.cs`);
    expect(JSON.parse(readFileSync(p, 'utf8')).content).toBe('a0');
  });

  gitTest('snapshot stores the nested repo list in state; Stop baselines repos created since', async () => {
    setup();
    const root = join(proj, NP);
    const st = storageDirFor(root, env);
    await hookEv('UserPromptSubmit');
    await hookEv('PreToolUse', 'Bash');
    expect((await firstWindowOf(st)).repos).toEqual([BE, FE]);
    initRepo(`${NP}/Added_Later`, { 'z.txt': 'z0' }); // appears after the snapshot
    write(`${NP}/${BE}/src/a.cs`, 'a1');
    await hookEv('Stop');
    expect(existsSync(baselinePath(st, `${BE}/src/a.cs`))).toBe(true);
    // a repo created after the snapshot is found by Stop's rescan: all its files are new
    expect(JSON.parse(readFileSync(baselinePath(st, 'Added_Later/z.txt'), 'utf8'))).toMatchObject({ existed: false });
    expect(existsSync(baselinePath(st, 'Added_Later'))).toBe(false);
  });

  gitTest('a truncated nested scan is logged', async () => {
    write('a/x.txt', '1');
    initRepo('r', { 'f.txt': '1' });
    const logs: string[] = [];
    const orig = fsp.readdir;
    // a deadline already in the past cuts the scan short
    const snap = await snapshotAll(proj, storage, { snapshotBudgetMs: -1, log: (m) => logs.push(m) });
    expect(snap).toBeUndefined();
    expect(logs.join('\n')).toContain('nested scan truncated');
    expect(fsp.readdir).toBe(orig);
  });

  gitTest('a git call killed at its timeout leaves no index.lock and the next snapshot works', async () => {
    for (let i = 0; i < 300; i++) write(`d/f${i}.ts`, `v${i}`);
    expect(await snapshot(proj, storage)).toBeDefined();
    const lock = join(storage, 'shadow.git', 'index.lock');
    for (const budget of [1, 15, 40, 80, 150]) {
      write('d/f1.ts', `changed${budget}`);
      await snapshot(proj, storage, { snapshotBudgetMs: budget, spawnWarm: () => undefined }); // no real warm-up: it would hold the index
      expect(existsSync(lock)).toBe(false);
    }
    expect(await snapshot(proj, storage)).toBeDefined();
    expect(existsSync(lock)).toBe(false);
  });
});

describe('per-call snapshot windows', () => {
  const call = (event: string, tool: string, id: string, input: Record<string, unknown> = { command: 'x' }) =>
    runHook(['--claude-review', event], JSON.stringify({ tool_name: tool, tool_use_id: id, tool_input: input }), { ...env, CLAUDE_PROJECT_DIR: proj });
  const plain = (event: string) => runHook(['--claude-review', event], '{}', { ...env, CLAUDE_PROJECT_DIR: proj });
  const open = async () => Object.keys((await readState(storage)).calls ?? {}).sort();

  gitTest('I1: PostToolUseFailure closes the window like PostToolUse', async () => {
    write('a.ts', 'v0');
    await plain('UserPromptSubmit');
    await call('PreToolUse', 'Bash', 'F');
    expect(await open()).toEqual(['F']);
    write('a.ts', 'v1');
    await call('PostToolUseFailure', 'Bash', 'F');
    expect(await open()).toEqual([]);
    expect(baseline('a.ts')!.content).toBe('v0');
    // a user change after the failed call is no longer Claude's
    write('b.ts', 'user');
    await call('PreToolUse', 'Bash', 'G');
    await call('PostToolUse', 'Bash', 'G');
    expect(baseline('b.ts')).toBeUndefined();
    expect(readFileSync(join(storage, 'hook.log'), 'utf8')).not.toContain('PostToolUseFailure unknown event');
  });

  gitTest('m1: the added-file guard sends one notice per Stop run, not one per open window', async () => {
    write('a.ts', 'v0');
    const outside = join(home, 'old.txt');
    writeFileSync(outside, 'user file');
    await new Promise((r) => setTimeout(r, 100));
    await plain('UserPromptSubmit');
    await call('PreToolUse', 'Bash', 'W1');
    await call('PreToolUse', 'Bash', 'W2');
    expect(await open()).toEqual(['W1', 'W2']);
    await fsp.rename(outside, join(proj, 'old.txt')); // older than both windows
    await plain('Stop');
    expect(baseline('old.txt')).toBeUndefined();
    expect(readNotices(storage).filter((n) => n.kind === 'fill-incomplete' && /not shown as added/.test(n.message))).toHaveLength(1);
  });

  gitTest('I2: background Pre, user saves X, Pre B, B edits X, Post B: X baseline is the saved content', async () => {
    write('x.ts', 'X0');
    await plain('UserPromptSubmit');
    await call('PreToolUse', 'Bash', 'BG', { command: 'serve', run_in_background: true });
    await call('PostToolUse', 'Bash', 'BG', { command: 'serve', run_in_background: true });
    write('x.ts', 'saved');
    writeFileSync(userSavesPath(storage), JSON.stringify([{ relPath: 'x.ts', at: Date.now() }]));
    await new Promise((r) => setTimeout(r, 20));
    await call('PreToolUse', 'Bash', 'B');
    write('x.ts', 'by B');
    await call('PostToolUse', 'Bash', 'B');
    expect(baseline('x.ts')).toMatchObject({ existed: true, content: 'saved' });
    expect(await open()).toEqual(['BG']);
    await plain('Stop');
    expect(baseline('x.ts')!.content).toBe('saved');
  });

  gitTest('an edit outside any window gets no baseline; inside a call the baseline is the content just before it', async () => {
    write('a.ts', 'v0');
    await plain('UserPromptSubmit');
    await call('PreToolUse', 'Bash', 'A');
    await call('PostToolUse', 'Bash', 'A');
    expect(await open()).toEqual([]);
    write('a.ts', 'user edit'); // between calls: not Claude's
    await call('PreToolUse', 'Bash', 'B');
    await call('PostToolUse', 'Bash', 'B');
    expect(baseline('a.ts')).toBeUndefined();
    await call('PreToolUse', 'Bash', 'C');
    write('a.ts', 'by shell');
    await call('PostToolUse', 'Bash', 'C');
    expect(baseline('a.ts')!.content).toBe('user edit');
    await plain('Stop');
    expect((await readState(storage)).running).toBe(false);
  });

  gitTest('a background call stays open after PostToolUse; Stop closes it and captures a late write', async () => {
    write('a.ts', 'v0');
    await plain('UserPromptSubmit');
    await call('PreToolUse', 'Bash', 'BG', { command: 'sleep 9', run_in_background: true });
    await call('PostToolUse', 'Bash', 'BG', { command: 'sleep 9', run_in_background: true });
    expect(await open()).toEqual(['BG']);
    expect((await readState(storage)).calls!.BG.background).toBe(true);
    write('a.ts', 'written after launch');
    expect(baseline('a.ts')).toBeUndefined();
    await plain('Stop');
    expect(baseline('a.ts')!.content).toBe('v0');
    const st = await readState(storage);
    expect(st.running).toBe(false);
    expect(st.calls).toBeUndefined();
  });

  gitTest('overlapping calls A and B: both windows close, none is lost, the file is captured once', async () => {
    write('a.ts', 'v0');
    await plain('UserPromptSubmit');
    await call('PreToolUse', 'Bash', 'A');
    await call('PreToolUse', 'Bash', 'B');
    expect(await open()).toEqual(['A', 'B']);
    write('a.ts', 'v1');
    await call('PostToolUse', 'Bash', 'A');
    expect(await open()).toEqual(['B']);
    await call('PostToolUse', 'Bash', 'B');
    expect(await open()).toEqual([]);
    expect(baseline('a.ts')!.content).toBe('v0');
  });

  gitTest('Post diffs against the oldest open window: Pre A, A edits X, Pre B, B edits X, Post B gives the content before A', async () => {
    write('x.ts', 'X0');
    await plain('UserPromptSubmit');
    await call('PreToolUse', 'Bash', 'A');
    write('x.ts', 'X1');
    await call('PreToolUse', 'Bash', 'B');
    write('x.ts', 'X2');
    await call('PostToolUse', 'Bash', 'B');
    expect(baseline('x.ts')!.content).toBe('X0');
    expect(await open()).toEqual(['A']); // only B's own window is deleted
    await call('PostToolUse', 'Bash', 'A');
    expect(await open()).toEqual([]);
    expect(baseline('x.ts')!.content).toBe('X0');
  });

  gitTest('Post for an id with no window diffs against the oldest open window and deletes nothing', async () => {
    write('a.ts', 'v0');
    await plain('UserPromptSubmit');
    await call('PreToolUse', 'Bash', 'A');
    write('a.ts', 'v1');
    await call('PostToolUse', 'Bash', 'nope');
    expect(await open()).toEqual(['A']);
    expect(baseline('a.ts')!.content).toBe('v0');
  });

  gitTest('Post for an unknown id with no window open does nothing', async () => {
    write('a.ts', 'v0');
    await plain('UserPromptSubmit');
    write('a.ts', 'v1');
    await call('PostToolUse', 'Bash', 'nope');
    expect(baseline('a.ts')).toBeUndefined();
  });

  gitTest('a call without tool_use_id gets a generated key and Stop closes it', async () => {
    write('a.ts', 'v0');
    await plain('UserPromptSubmit');
    await runHook(['--claude-review', 'PreToolUse'], JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'x' } }), { ...env, CLAUDE_PROJECT_DIR: proj });
    const keys = await open();
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(/^gen-\d+-/);
    expect(readFileSync(join(storage, 'hook.log'), 'utf8')).toContain('no tool_use_id; using gen-');
    write('a.ts', 'v1');
    await plain('Stop');
    expect(baseline('a.ts')!.content).toBe('v0');
  });

  gitTest('an mcp file tool is windowed; an mcp search tool is not', async () => {
    write('a.ts', 'v0');
    await plain('UserPromptSubmit');
    await call('PreToolUse', 'mcp__github__search', 'S');
    expect(await open()).toEqual([]);
    await call('PreToolUse', 'mcp__fs__write_file', 'W', { path: 'a.ts' });
    expect(await open()).toEqual(['W']);
    write('a.ts', 'v1');
    await call('PostToolUse', 'mcp__fs__write_file', 'W');
    expect(baseline('a.ts')!.content).toBe('v0');
  });

  gitTest('a late Pre (the turn already stopped) writes nothing', async () => {
    write('a.ts', 'v0');
    await plain('UserPromptSubmit');
    await plain('Stop');
    await call('PreToolUse', 'Bash', 'LATE');
    const st = await readState(storage);
    expect(st.running).toBe(false);
    expect(st.calls).toBeUndefined();
  });

  gitTest('a 0.3.2-shaped state (turn snapshot, no calls) still fills at Stop', async () => {
    write('a.ts', 'v0');
    await plain('UserPromptSubmit');
    const snap = await snapshotAll(proj, storage);
    await writeState(storage, { running: true, snapshot: snap!.tree, nestedSnapshots: snap!.nested, nestedRepos: snap!.repos, nestedScan: snap!.scan });
    expect((await readState(storage)).calls).toBeUndefined();
    write('a.ts', 'v1');
    await plain('Stop');
    expect(baseline('a.ts')!.content).toBe('v0');
    expect((await readState(storage)).running).toBe(false);
  });

  gitTest('diffSinceSnapshot honours the skip callback', async () => {
    write('a.ts', 'v0');
    write('b.ts', 'v0');
    const snap = (await snapshotAll(proj, storage))!;
    write('a.ts', 'v1');
    write('b.ts', 'v1');
    const n = await diffSinceSnapshot(proj, storage, snap, { skip: (r) => r === 'a.ts' });
    expect(n).toEqual({ created: 1, complete: true });
    expect(baseline('a.ts')).toBeUndefined();
    expect(baseline('b.ts')!.content).toBe('v0');
  });

  test('a lock whose holder pid is dead is stale at once', async () => {
    const lock = join(storage, 'snapshot.lock');
    mkdirSync(storage, { recursive: true });
    const child = execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))']).toString();
    writeFileSync(lock, child); // the child has exited
    const t0 = Date.now();
    expect(await withSnapshotLock(storage, async () => 'ok', 3000)).toBe('ok');
    expect(Date.now() - t0).toBeLessThan(1500);
  });

  test('a lock held by a live pid is respected', async () => {
    const lock = join(storage, 'snapshot.lock');
    mkdirSync(storage, { recursive: true });
    writeFileSync(lock, String(process.pid));
    try {
      expect(await withSnapshotLock(storage, async () => 'ok', 300)).toBeUndefined();
    } finally {
      rmSync(lock, { force: true });
    }
  });

  test('state writes use unique temp names and leave none behind; writeState replaces, updateState keeps', async () => {
    mkdirSync(storage, { recursive: true });
    const names = new Set<string>();
    const realRename = fsp.rename;
    const spy = vi.spyOn(fsp, 'rename').mockImplementation(async (a, b) => {
      if (String(b).endsWith('state.json')) names.add(String(a));
      return realRename(a, b);
    });
    try {
      await Promise.all([1, 2, 3, 4].map((i) => writeState(storage, { running: true, lockedBy: `s${i}` })));
    } finally {
      spy.mockRestore();
    }
    expect(names.size).toBe(4);
    expect([...names].every((n) => !n.endsWith('state.json.tmp'))).toBe(true);
    expect((await fsp.readdir(storage)).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    const win = { nested: {}, repos: [], scan: { truncated: false, at: 1 }, startedAt: 5, background: false };
    await writeState(storage, { running: true, linked: ['/x'], calls: { k: win } });
    await updateState(storage, (st) => {
      st.lockedBy = 'me';
    });
    let st = await readState(storage);
    expect(st.linked).toEqual(['/x']);
    expect(st.calls!.k.startedAt).toBe(5);
    expect(st.lockedBy).toBe('me');
    await writeState(storage, { running: false }); // replace: everything else dropped
    st = await readState(storage);
    expect(st.linked).toBeUndefined();
    expect(st.calls).toBeUndefined();
    expect(st.lockedBy).toBeUndefined();
  });

  gitTest('I1: a Pre waits for a live lock holder longer than 5 s and still gets its window', async () => {
    write('a.ts', 'v0');
    await plain('UserPromptSubmit');
    const lock = join(storage, 'snapshot.lock');
    writeFileSync(lock, String(process.pid)); // a live holder
    setTimeout(() => rmSync(lock, { force: true }), 6500);
    await call('PreToolUse', 'Bash', 'SLOW');
    expect(await open()).toEqual(['SLOW']);
  });

  gitTest('I2: a Post that cannot diff in time keeps its window; Stop then captures the change', async () => {
    write('a.ts', 'v0');
    await plain('UserPromptSubmit');
    await call('PreToolUse', 'Bash', 'A');
    write('a.ts', 'v1');
    // a hook run that has no time left: the budget is spent before the diff can start
    const real = Date.now;
    let calls = 0;
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => (calls++ < 2 ? real() : real() + 60000));
    try {
      await call('PostToolUse', 'Bash', 'A');
    } finally {
      spy.mockRestore();
    }
    expect(await open()).toEqual(['A']);
    expect(baseline('a.ts')).toBeUndefined();
    await plain('Stop');
    expect(baseline('a.ts')!.content).toBe('v0');
  });

  gitTest('I3: concurrent stealers of a dead-pid lock produce exactly one holder at a time', async () => {
    mkdirSync(storage, { recursive: true });
    const dead = execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))']).toString();
    writeFileSync(join(storage, 'snapshot.lock'), dead);
    let active = 0;
    let max = 0;
    const results = await Promise.all(
      [1, 2, 3, 4, 5, 6].map(() =>
        withSnapshotLock(storage, async () => {
          active++;
          max = Math.max(max, active);
          await new Promise((r) => setTimeout(r, 40));
          active--;
          return 'ok';
        }, 10000),
      ),
    );
    expect(results.every((r) => r === 'ok')).toBe(true);
    expect(max).toBe(1);
    expect(existsSync(join(storage, 'snapshot.lock'))).toBe(false);
    expect((await fsp.readdir(storage)).filter((f) => f.endsWith('.stale'))).toEqual([]);
  });

  gitTest('I4: startedAt is taken inside the lock, after the snapshot, so it follows snapshot order', async () => {
    write('a.ts', 'v0');
    await plain('UserPromptSubmit');
    const lock = join(storage, 'snapshot.lock');
    writeFileSync(lock, String(process.pid));
    const t0 = Date.now();
    setTimeout(() => rmSync(lock, { force: true }), 700);
    await Promise.all([call('PreToolUse', 'Bash', 'A'), call('PreToolUse', 'Bash', 'B')]);
    const wins = Object.values((await readState(storage)).calls!);
    expect(wins).toHaveLength(2);
    for (const w of wins) expect(w.startedAt).toBeGreaterThanOrEqual(t0 + 650);
  });

  gitTest('I2 residual: a target that throws inside the diff keeps the window after Post; Stop then captures the change', async () => {
    write('a.ts', 'v0');
    await plain('UserPromptSubmit');
    await call('PreToolUse', 'Bash', 'A');
    write('a.ts', 'v1');
    inject.failDiffOnce = true;
    try {
      await call('PostToolUse', 'Bash', 'A');
    } finally {
      inject.failDiffOnce = false;
    }
    expect(await open()).toEqual(['A']);
    expect(baseline('a.ts')).toBeUndefined();
    await plain('Stop');
    expect(baseline('a.ts')!.content).toBe('v0');
    expect((await readState(storage)).calls).toBeUndefined();
  });
});

describe('timeout notices and warm-up', () => {
  const noticeKinds = () => readNotices(storage).map((n) => `${n.kind}:${n.message}`);
  const warmFile = () => join(storage, 'shadow.git', 'warm.json');

  gitTest('at most one warm-up is started per snapshot run, even when several targets time out', async () => {
    write('top.txt', 't');
    for (const r of ['n1', 'n2']) {
      write(`${r}/f.txt`, r);
      execFileSync('git', ['init', '-q'], { cwd: join(proj, r) });
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '-A'], { cwd: join(proj, r) });
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'i'], { cwd: join(proj, r) });
    }
    const first = await snapshotAll(proj, storage); // creates every shadow repo
    expect(Object.keys(first!.nested).sort()).toEqual(['n1', 'n2']);
    let spawned = 0;
    const logs: string[] = [];
    inject.hangAdd = true;
    try {
      await snapshotAll(proj, storage, { snapshotBudgetMs: 4500, log: (m) => logs.push(m), spawnWarm: () => (spawned++, process.pid) });
    } finally {
      inject.hangAdd = false;
    }
    expect(spawned).toBe(1);
    expect(logs.filter((m) => m.includes('one already started in this run'))).toHaveLength(2);
  });

  gitTest('a timed-out snapshot writes a notice and warm.json, and starts a detached warm-up', async () => {
    write('a.ts', 'v0');
    expect(await snapshot(proj, storage)).toBeTruthy(); // creates the shadow repo
    const started: { command: string; args: string[] }[] = [];
    const notices: string[] = [];
    inject.hangAdd = true;
    let res;
    try {
      res = await snapshotAll(proj, storage, {
      snapshotBudgetMs: 3000,
      notice: (kind, message) => {
        notices.push(kind);
        appendNotice(storage, { kind, folder: proj, message });
      },
      spawnWarm: (command, args) => {
        started.push({ command, args });
        return process.pid; // any live pid
      },
      });
    } finally {
      inject.hangAdd = false;
    }
    expect(res).toBeUndefined();
    expect(notices).toContain('snapshot-timeout');
    expect(noticeKinds().some((k) => k.startsWith('snapshot-timeout:snapshot timed out (1 files)'))).toBe(true);
    expect(started).toHaveLength(1);
    expect(started[0].args.slice(0, 2).join(' ')).toContain('--git-dir=');
    expect(started[0].args).toContain('add');
    expect(started[0].args).toContain('-A');
    const warm = JSON.parse(readFileSync(warmFile(), 'utf8'));
    expect(warm.pid).toBe(process.pid);
    expect(typeof warm.startedAt).toBe('number');
  });

  gitTest('no second warm-up while one is alive; the next snapshot skips the target with a notice', async () => {
    write('a.ts', 'v0');
    await snapshot(proj, storage);
    writeFileSync(warmFile(), JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
    let spawned = 0;
    const seen: string[] = [];
    const opts = { notice: (_k: string, m: string) => void seen.push(m), spawnWarm: () => (spawned++, process.pid) };
    expect(await snapshotAll(proj, storage, opts as never)).toBeUndefined();
    expect(seen).toEqual(['still indexing (warm-up running)']);
    expect(spawned).toBe(0);
    // a timeout cannot start another one either
    expect(await snapshotAll(proj, storage, { ...opts, snapshotBudgetMs: 1 } as never)).toBeUndefined();
    expect(spawned).toBe(0);
  });

  gitTest('a dead warm-up pid: warm.json removed, stale index.lock cleared, snapshot succeeds', async () => {
    write('a.ts', 'v0');
    await snapshot(proj, storage);
    const dead = spawnSync(process.execPath, ['-e', '0']).pid!; // exited: pid is gone
    writeFileSync(warmFile(), JSON.stringify({ pid: dead, startedAt: Date.now() }));
    writeFileSync(join(storage, 'shadow.git', 'index.lock'), ''); // fresh, so only the warm-up rule can clear it
    const res = await snapshotAll(proj, storage, {});
    expect(res?.tree).toBeTruthy();
    expect(existsSync(warmFile())).toBe(false);
    expect(existsSync(join(storage, 'shadow.git', 'index.lock'))).toBe(false);
  });

  gitTest('no warm-up when the file count is unknown or over the cap', async () => {
    write('a.ts', 'v0');
    await snapshot(proj, storage);
    let spawned = 0;
    const spawnWarm = () => (spawned++, process.pid);
    await snapshotAll(proj, storage, { snapshotBudgetMs: 0, spawnWarm }); // dies before ls-files, also on a fast machine: count unknown
    expect(spawned).toBe(0);
    expect(existsSync(warmFile())).toBe(false);
    write('b.ts', 'v0');
    inject.hangAdd = true;
    try {
      await snapshotAll(proj, storage, { snapshotBudgetMs: 3000, maxFiles: 1, spawnWarm }); // 2 files: too many (not a timeout)
    } finally {
      inject.hangAdd = false;
    }
    expect(spawned).toBe(0);
  });

  gitTest('warm.json: provisional blocks a second warm-up; older than 15 min is dead', async () => {
    write('a.ts', 'v0');
    await snapshot(proj, storage);
    writeFileSync(warmFile(), JSON.stringify({ startedAt: Date.now() })); // provisional, no pid yet
    const seen: string[] = [];
    expect(await snapshotAll(proj, storage, { notice: (_k, m) => void seen.push(m) })).toBeUndefined();
    expect(seen).toEqual(['still indexing (warm-up running)']);
    writeFileSync(warmFile(), JSON.stringify({ pid: process.pid, startedAt: Date.now() - 16 * 60 * 1000 }));
    expect((await snapshotAll(proj, storage, {}))?.tree).toBeTruthy();
    expect(existsSync(warmFile())).toBe(false);
  });

  gitTest('a warming target makes the Post/Stop fill write a fill-incomplete notice', async () => {
    write('a.ts', 'v0');
    const snap = (await snapshotAll(proj, storage, {}))!;
    write('a.ts', 'v1');
    writeFileSync(warmFile(), JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
    const kinds: string[] = [];
    const r = await diffSinceSnapshot(proj, storage, { tree: snap.tree, nested: snap.nested, repos: snap.repos, scan: snap.scan }, { notice: (k) => void kinds.push(k) });
    expect(r.complete).toBe(false);
    expect(kinds).toContain('fill-incomplete');
    expect(baseline('a.ts')).toBeUndefined();
  });

  test('the real wrapper deletes warm.json when git ends, and kills a hung git at its limit', async () => {
    const waitGone = async (f: string) => {
      for (let i = 0; i < 100 && existsSync(f); i++) await new Promise((r) => setTimeout(r, 100));
      return !existsSync(f);
    };
    const f1 = join(proj, 'w1.json');
    writeFileSync(f1, '{}');
    expect(spawnWarmWrapper(process.execPath, ['-e', '0'], process.env, f1)).toBeGreaterThan(0);
    expect(await waitGone(f1)).toBe(true);
    const f2 = join(proj, 'w2.json');
    writeFileSync(f2, '{}');
    spawnWarmWrapper(process.execPath, ['-e', 'setTimeout(()=>{},60000)'], process.env, f2, 400);
    expect(await waitGone(f2)).toBe(true);
  });

  gitTest('too many files and ignored cap produce notices', async () => {
    write('a.ts', '1');
    write('b.ts', '2');
    const seen: string[] = [];
    await snapshotAll(proj, storage, { maxFiles: 1, notice: (k) => void seen.push(k) });
    expect(seen).toContain('too-many-files');
  });
});

describe('added-file guard: existed:false only for files born inside the window', () => {
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const allBaselines = async (): Promise<BaselineRecord[]> => {
    const d = join(storage, 'baselines');
    if (!existsSync(d)) return [];
    return Promise.all((await fsp.readdir(d)).map(async (f) => JSON.parse(await fsp.readFile(join(d, f), 'utf8')) as BaselineRecord));
  };
  const added = async () => (await allBaselines()).filter((b) => !b.existed).map((b) => b.relPath).sort();

  gitTest('git init in a folder whose files the parent ignores: they are not added; a file made by the call is', async () => {
    write('.gitignore', 'dist/\n*.db\n');
    write('backend/app.py', 'print(1)');
    write('backend/dist/bundle.js', 'built');
    write('backend/data.db', Buffer.alloc(2 * 1024 * 1024, 1));
    await pause(100);
    const logs: string[] = [];
    const kinds: string[] = [];
    const opts = { log: (m: string) => logs.push(m), notice: (k: string) => void kinds.push(k) };
    const snap = await snapshotAll(proj, storage, opts);
    execFileSync('git', ['init', '-q'], { cwd: join(proj, 'backend') });
    write('backend/made.txt', 'new');
    const r = await diffSinceSnapshot(proj, storage, snap!, opts);
    expect(await added()).toEqual(['backend/made.txt']);
    expect(baseline('backend/data.db')).toBeUndefined();
    expect(baseline('backend/dist/bundle.js')).toBeUndefined();
    expect(baseline('backend/app.py')).toBeUndefined(); // in the parent tree and unchanged
    expect(r.created).toBe(1);
    expect(logs.join('\n')).toContain('skipped add (not in the snapshot, but may have existed): backend/data.db');
    expect(logs.join('\n')).toContain('skipped add (not in the snapshot, but may have existed): backend/dist/bundle.js');
    expect(kinds.filter((k) => k === 'fill-incomplete')).toHaveLength(1);
  });

  gitTest('a .gitignore edit that un-ignores files: they are not added; the .gitignore and a new file elsewhere are recorded', async () => {
    write('.gitignore', 'build/\n*.db\n');
    write('a.txt', 'x');
    write('build/out.bin', 'built');
    write('big.db', Buffer.alloc(2 * 1024 * 1024, 1));
    await pause(100);
    const logs: string[] = [];
    const opts = { log: (m: string) => logs.push(m) };
    const snap = await snapshotAll(proj, storage, opts);
    writeFileSync(join(proj, '.gitignore'), '# cleared\n');
    write('build/new.bin', 'fresh'); // the snapshot did not look into build/, so this may be a file that was replaced
    write('new.bin', 'fresh');
    await diffSinceSnapshot(proj, storage, snap!, opts);
    expect(await added()).toEqual(['new.bin']);
    expect(baseline('.gitignore')).toMatchObject({ existed: true, content: 'build/\n*.db\n' });
    expect(baseline('build/out.bin')).toBeUndefined();
    expect(baseline('big.db')).toBeUndefined();
    expect(logs.join('\n')).toContain('skipped add (not in the snapshot, but may have existed): build/out.bin');
  });

  gitTest('birth time 0 (unknown): no existed:false baseline, the skip is logged', async () => {
    write('a.txt', 'a0');
    const snap = await snapshotAll(proj, storage);
    write('new.txt', 'n');
    write('a.txt', 'a1');
    const real = fsp.stat.bind(fsp);
    const stat = vi.spyOn(fsp, 'stat').mockImplementation((async (p: Parameters<typeof fsp.stat>[0], o?: Parameters<typeof fsp.stat>[1]) => {
      const st = await real(p, o as never);
      Object.defineProperty(st, 'birthtimeMs', { value: 0 });
      return st;
    }) as typeof fsp.stat);
    const logs: string[] = [];
    try {
      await diffSinceSnapshot(proj, storage, snap!, { log: (m) => logs.push(m) });
    } finally {
      stat.mockRestore();
    }
    expect(baseline('new.txt')).toBeUndefined();
    expect(baseline('a.txt')).toMatchObject({ existed: true, content: 'a0' }); // existed:true is unaffected
    expect(logs.join('\n')).toContain('skipped add (file older than call): new.txt [birth time unknown]');
  });

  gitTest('window start unknown (legacy state, no scan): no existed:false baseline', async () => {
    write('a.txt', 'a0');
    const snap = await snapshotAll(proj, storage);
    write('new.txt', 'n');
    const logs: string[] = [];
    await fillBaselinesFromSnapshot(proj, storage, snap!.tree, { log: (m) => logs.push(m) }, snap!.nested, snap!.repos);
    expect(baseline('new.txt')).toBeUndefined();
    expect(logs.join('\n')).toContain('skipped add (file older than call): new.txt');
  });

  gitTest('mv of an old file inside the folder: only the deletion is recorded (Undo restores a, b stays)', async () => {
    write('a.txt', 'content');
    await pause(100);
    const snap = await snapshotAll(proj, storage);
    await fsp.rename(join(proj, 'a.txt'), join(proj, 'b.txt')); // keeps the birth time
    await diffSinceSnapshot(proj, storage, snap!, {});
    expect(baseline('a.txt')).toMatchObject({ existed: true, content: 'content' });
    expect(baseline('b.txt')).toBeUndefined();
  });

  gitTest('an old file moved in from outside the folder is not marked as added', async () => {
    const outside = join(home, 'moved.txt');
    writeFileSync(outside, 'user file');
    await pause(100);
    const snap = await snapshotAll(proj, storage);
    await fsp.rename(outside, join(proj, 'moved.txt'));
    const logs: string[] = [];
    await diffSinceSnapshot(proj, storage, snap!, { log: (m) => logs.push(m) });
    expect(baseline('moved.txt')).toBeUndefined();
    expect(logs.join('\n')).toContain('skipped add (file older than call): moved.txt');
  });
});

describe('session id on shell baselines', () => {
  gitTest('diffSinceSnapshot stamps the sessionId on existing and added files', async () => {
    write('a.ts', 'old');
    const snap = await snapshotAll(proj, storage);
    await new Promise((r) => setTimeout(r, 20));
    write('a.ts', 'new');
    write('fresh.ts', 'born in window');
    await diffSinceSnapshot(proj, storage, snap!, { sessionId: 's-4' });
    expect(baseline('a.ts')).toMatchObject({ existed: true, sessionId: 's-4' });
    expect(baseline('fresh.ts')).toMatchObject({ existed: false, sessionId: 's-4' });
  });
  gitTest('without the sessionId option the shell baselines have no sessionId key', async () => {
    write('a.ts', 'old');
    const snap = await snapshotAll(proj, storage);
    await new Promise((r) => setTimeout(r, 20));
    write('a.ts', 'new');
    write('fresh.ts', 'born in window');
    await diffSinceSnapshot(proj, storage, snap!);
    expect(baseline('a.ts')).toBeDefined();
    expect(baseline('fresh.ts')).toBeDefined();
    expect('sessionId' in baseline('a.ts')!).toBe(false);
    expect('sessionId' in baseline('fresh.ts')!).toBe(false);
  });
  gitTest('newRepoBaselines stamps the sessionId', async () => {
    const snap = await snapshotAll(proj, storage);
    execFileSync('git', ['init', '-q'], { cwd: proj });
    write('fresh/new.txt', 'n');
    execFileSync('git', ['init', '-q'], { cwd: join(proj, 'fresh') });
    await newRepoBaselines(proj, storage, [], { sessionId: 's-5' }, snap!.scan);
    expect(baseline('fresh/new.txt')).toMatchObject({ existed: false, sessionId: 's-5' });
  });
});

describe('unreliable creation time: a change is missed, never a file marked added', () => {
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const MSG = "New files created by shell commands can't be shown as added on this filesystem.";
  const run = (event: string, tool?: string) =>
    runHook(['--claude-review', event], JSON.stringify(tool ? { tool_name: tool, tool_input: { command: 'sed -i s/a/b/ a.ts' } } : {}), { ...env, CLAUDE_PROJECT_DIR: proj });

  gitTest('reliable: a file born inside the window gets existed:false and no birthtime notice', async () => {
    write('a.txt', 'a0');
    const snap = await snapshotAll(proj, storage, { birthtimeReliable: true });
    await pause(20);
    write('new.txt', 'n');
    const kinds: string[] = [];
    await diffSinceSnapshot(proj, storage, snap!, { birthtimeReliable: true, notice: (k) => void kinds.push(k) });
    expect(baseline('new.txt')).toMatchObject({ existed: false });
    expect(kinds).not.toContain('birthtime-unreliable');
  });

  gitTest('unreliable: no existed:false baseline, the skip is logged, one notice; a modified file is still baselined', async () => {
    write('a.txt', 'a0');
    const snap = await snapshotAll(proj, storage, { birthtimeReliable: false });
    await pause(20);
    write('new.txt', 'n');
    write('new2.txt', 'n');
    write('a.txt', 'a1');
    const logs: string[] = [];
    const notes: { kind: string; message: string }[] = [];
    await diffSinceSnapshot(proj, storage, snap!, { birthtimeReliable: false, log: (m) => logs.push(m), notice: (kind, message) => void notes.push({ kind, message }) });
    expect(baseline('new.txt')).toBeUndefined();
    expect(baseline('new2.txt')).toBeUndefined();
    expect(baseline('a.txt')).toMatchObject({ existed: true, content: 'a0' });
    expect(logs.join('\n')).toContain('skipped add (file older than call): new.txt [birth time unknown]');
    expect(notes.filter((n) => n.kind === 'birthtime-unreliable')).toEqual([{ kind: 'birthtime-unreliable', message: MSG }]);
  });

  gitTest('unreliable: stageIgnored in diff mode stages nothing, so a new ignored .env gets no baseline', async () => {
    write('.gitignore', '.env\n');
    write('a.txt', 'x');
    const snap = await snapshotAll(proj, storage, { birthtimeReliable: false });
    await pause(20);
    write('.env', 'SECRET=new');
    const logs: string[] = [];
    expect((await diffSinceSnapshot(proj, storage, snap!, { birthtimeReliable: false, log: (m) => logs.push(m) })).created).toBe(0);
    expect(baseline('.env')).toBeUndefined();
    expect(logs.join('\n')).toContain('ignored files: creation time unreliable; no new ignored files staged');
  });

  gitTest('unreliable: an existing ignored file that is modified is not staged as new (Undo would delete it)', async () => {
    write('.gitignore', '.env\n');
    write('.env', 'SECRET=old');
    write('a.txt', 'x');
    const snap = await snapshotAll(proj, storage, { birthtimeReliable: false });
    write('.env', 'SECRET=changed');
    await diffSinceSnapshot(proj, storage, snap!, { birthtimeReliable: false });
    expect(baseline('.env')?.existed).not.toBe(false);
  });

  gitTest('unreliable: findFreshRepos ignores .git birth time; the repo is treated as new, its files are never marked added', async () => {
    mkdirSync(join(proj, 'old'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: join(proj, 'old') });
    write('old/f.txt', 'real');
    await pause(2500);
    const snap = await snapshotAll(proj, storage, { birthtimeReliable: false });
    const logs: string[] = [];
    // Reliable: the old repo is skipped without a word (see the test above). Unreliable: it is checked, and every add is refused.
    expect(await newRepoBaselines(proj, storage, [], { birthtimeReliable: false, log: (m) => logs.push(m) }, { truncated: false, at: snap!.scan.at })).toBe(0);
    expect(baseline('old/f.txt')).toBeUndefined();
    expect(logs.join('\n')).toMatch(/new repo old: 1 file\(s\) older than the window/);
    // A truncated snapshot-time scan still decides on its own.
    const logs2: string[] = [];
    expect(await newRepoBaselines(proj, storage, [], { birthtimeReliable: false, log: (m) => logs2.push(m) }, { truncated: true, at: snap!.scan.at })).toBe(0);
    expect(logs2.join('\n')).toContain('new repo check skipped');
  });

  gitTest('a repo that existed before the window is skipped silently when the creation time is reliable', async () => {
    mkdirSync(join(proj, 'old'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: join(proj, 'old') });
    write('old/f.txt', 'real');
    await pause(2500);
    const snap = await snapshotAll(proj, storage, { birthtimeReliable: true });
    const logs: string[] = [];
    expect(await newRepoBaselines(proj, storage, [], { birthtimeReliable: true, log: (m) => logs.push(m) }, { truncated: false, at: snap!.scan.at })).toBe(0);
    expect(logs.join('\n')).not.toMatch(/new repo old/);
  });

  gitTest('hook run with the probe saying unreliable writes one birthtime-unreliable notice and no added baseline', async () => {
    birth.reliable = false;
    write('a.ts', 'foo');
    await run('UserPromptSubmit');
    await run('PreToolUse', 'Bash');
    await pause(20);
    write('made.ts', 'new');
    write('a.ts', 'bar');
    await run('Stop');
    expect(baseline('made.ts')).toBeUndefined();
    expect(baseline('a.ts')).toMatchObject({ existed: true, content: 'foo' });
    const notices = readNotices(storage).filter((n) => n.kind === 'birthtime-unreliable');
    expect(notices).toHaveLength(1);
    expect(notices[0].message).toBe(MSG);
    expect(birth.calls).toBeGreaterThan(0);
  });

  gitTest('hook run with the probe saying reliable still records a file made in the call as added', async () => {
    write('a.ts', 'foo');
    await run('UserPromptSubmit');
    await run('PreToolUse', 'Bash');
    await pause(20);
    write('made.ts', 'new');
    await run('Stop');
    expect(baseline('made.ts')).toMatchObject({ existed: false });
    expect(readNotices(storage).filter((n) => n.kind === 'birthtime-unreliable')).toHaveLength(0);
  });
});

describe('probe files are never baselined', () => {
  const PROBE = '.claude-review-probe-4242-abcd1234';
  gitTest('a probe file created in the window is not marked added (reliable creation time)', async () => {
    write('a.txt', 'a0');
    const snap = await snapshotAll(proj, storage, { birthtimeReliable: true });
    await new Promise((r) => setTimeout(r, 20));
    write(PROBE, 'x');
    write('sub/' + PROBE, 'x');
    write('real.txt', 'r');
    await diffSinceSnapshot(proj, storage, snap!, { birthtimeReliable: true });
    expect(baseline(PROBE)).toBeUndefined();
    expect(baseline('sub/' + PROBE)).toBeUndefined();
    expect(baseline('real.txt')).toMatchObject({ existed: false });
  });
  gitTest('a probe file left in the snapshot and then changed or deleted gets no baseline', async () => {
    write(PROBE, 'x');
    write('a.txt', 'a0');
    const snap = await snapshotAll(proj, storage);
    rmSync(join(proj, PROBE));
    write('a.txt', 'a1');
    await diffSinceSnapshot(proj, storage, snap!, {});
    expect(baseline(PROBE)).toBeUndefined();
    expect(baseline('a.txt')).toMatchObject({ existed: true, content: 'a0' });
  });
});

describe('withSnapshotLock token and zero wait', () => {
  const lock = () => join(storage, 'snapshot.lock');
  const makeStale = async () => {
    mkdirSync(storage, { recursive: true });
    writeFileSync(lock(), String(process.pid)); // a live pid: stale by age alone
    const old = new Date(Date.now() - 5 * 60 * 1000);
    await fsp.utimes(lock(), old, old);
  };

  test('the lock holds the pid first, then a random suffix, and is removed on release', async () => {
    let seen = '';
    await withSnapshotLock(storage, async () => {
      seen = readFileSync(lock(), 'utf8');
    });
    expect(seen).toMatch(new RegExp(`^${process.pid}-[0-9a-f]{8,}$`));
    expect(existsSync(lock())).toBe(false);
  });

  test('two holders never share a token', async () => {
    const tokens: string[] = [];
    for (let i = 0; i < 3; i++) await withSnapshotLock(storage, async () => void tokens.push(readFileSync(lock(), 'utf8')));
    expect(new Set(tokens).size).toBe(3);
  });

  test('a lock taken by someone else after ours was taken from us survives our release', async () => {
    const theirs = '77777-someoneelse';
    const r = await withSnapshotLock(storage, async () => {
      rmSync(lock(), { force: true }); // our lock was stolen as stale ...
      writeFileSync(lock(), theirs); // ... and another holder took it
      return 'ran';
    });
    expect(r).toBe('ran');
    expect(readFileSync(lock(), 'utf8')).toBe(theirs);
  });

  test('release with the lock already gone does not throw', async () => {
    expect(await withSnapshotLock(storage, async () => void rmSync(lock(), { force: true }))).toBeUndefined();
    expect(existsSync(lock())).toBe(false);
  });

  test('waitMs 0 on a free lock succeeds', async () => {
    expect(await withSnapshotLock(storage, async () => 'ok', 0)).toBe('ok');
  });

  test('waitMs 0 on a held (live, fresh) lock gives up without waiting', async () => {
    mkdirSync(storage, { recursive: true });
    writeFileSync(lock(), `${process.pid}-held`);
    const t0 = Date.now();
    expect(await withSnapshotLock(storage, async () => 'ok', 0)).toBeUndefined();
    expect(Date.now() - t0).toBeLessThan(2000); // generous: only guards against waiting out the default 5 s
    expect(readFileSync(lock(), 'utf8')).toBe(`${process.pid}-held`);
  });

  test('waitMs 0 respects a 0.5.0 lock that holds only a live bare pid', async () => {
    mkdirSync(storage, { recursive: true });
    writeFileSync(lock(), String(process.pid)); // fresh, no token suffix
    const fn = vi.fn(async () => 'ran');
    expect(await withSnapshotLock(storage, fn, 0)).toBeUndefined();
    expect(fn).not.toHaveBeenCalled();
    expect(readFileSync(lock(), 'utf8')).toBe(String(process.pid));
  });

  test('a release whose read keeps failing does not throw and leaves the lock file', async () => {
    const spy = vi.spyOn(fsp, 'readFile').mockRejectedValue(Object.assign(new Error('busy'), { code: 'EBUSY' }));
    try {
      expect(await withSnapshotLock(storage, async () => 'ok', 0)).toBe('ok');
    } finally {
      spy.mockRestore();
    }
    expect(existsSync(lock())).toBe(true); // not removed: we could not confirm the token
    rmSync(lock(), { force: true });
  });

  test('two callers on one stale lock never run fn at the same time', async () => {
    await makeStale();
    let running = 0;
    let peak = 0;
    const fn = async () => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, 30));
      running--;
      return 'ok';
    };
    const results = await Promise.all([withSnapshotLock(storage, fn, 3000), withSnapshotLock(storage, fn, 3000)]);
    expect(peak).toBe(1);
    expect(results).toEqual(['ok', 'ok']);
    expect(existsSync(lock())).toBe(false);
  });

  test('waitMs 0 on a stale lock (by age) steals it and succeeds', async () => {
    await makeStale();
    expect(await withSnapshotLock(storage, async () => 'ok', 0)).toBe('ok');
    expect(existsSync(lock())).toBe(false);
  });

  test('waitMs 0 on a lock whose holder pid is dead steals it, with the new token format too', async () => {
    mkdirSync(storage, { recursive: true });
    writeFileSync(lock(), '999999-deadbeef');
    expect(await withSnapshotLock(storage, async () => 'ok', 0)).toBe('ok');
  });
});

describe('withSnapshotLock waiting signal', () => {
  const lock = () => join(storage, 'snapshot.lock');
  const signal = () => join(storage, 'snapshot.lock.waiting');
  const hold = () => {
    mkdirSync(storage, { recursive: true });
    writeFileSync(lock(), `${process.pid}-held`);
  };

  test('a free lock costs one write and no signal', async () => {
    mkdirSync(storage, { recursive: true });
    const write = vi.spyOn(fsp, 'writeFile');
    const stat = vi.spyOn(fsp, 'stat');
    const rm = vi.spyOn(fsp, 'rm');
    try {
      expect(await withSnapshotLock(storage, async () => 'ok')).toBe('ok');
      expect(write.mock.calls.map((c) => String(c[0]))).toEqual([lock()]);
      expect(rm.mock.calls.map((c) => String(c[0]))).toEqual([lock()]);
      expect(stat).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });

  test('a waiter signals while it waits, renews the signal, and removes it once it has the lock', async () => {
    hold();
    let inside: boolean | undefined;
    const run = withSnapshotLock(storage, async () => void (inside = existsSync(signal())), 10_000);
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    for (let i = 0; i < 100 && !existsSync(signal()); i++) await wait(20);
    expect(await lockWanted(storage)).toBe(true);
    const old = new Date(Date.now() - 60_000);
    await fsp.utimes(signal(), old, old);
    expect(await lockWanted(storage)).toBe(false);
    for (let i = 0; i < 100 && !(await lockWanted(storage)); i++) await wait(20);
    expect(await lockWanted(storage)).toBe(true);
    rmSync(lock(), { force: true });
    await run;
    expect(inside).toBe(false);
    expect(existsSync(signal())).toBe(false);
  }, 15_000);

  test('a waiter that gives up removes its signal; a caller with no wait never signals', async () => {
    hold();
    expect(await withSnapshotLock(storage, async () => 'ok', 300)).toBeUndefined();
    expect(existsSync(signal())).toBe(false);
    const write = vi.spyOn(fsp, 'writeFile');
    try {
      expect(await withSnapshotLock(storage, async () => 'ok', 0)).toBeUndefined();
      expect(write.mock.calls.every((c) => String(c[0]) === lock())).toBe(true);
    } finally {
      write.mockRestore();
    }
  });

  test('the storage folder is deleted while a caller waits: it gets the lock in a new folder', async () => {
    hold();
    const run = withSnapshotLock(storage, async () => 'ok', 5000);
    for (let i = 0; i < 100 && !existsSync(signal()); i++) await new Promise((r) => setTimeout(r, 20));
    const real = fsp.mkdir.bind(fsp);
    let failed = 0;
    const mkdir = vi.spyOn(fsp, 'mkdir').mockImplementation((async (p: never, o: never) => {
      if (failed++ === 0) throw Object.assign(new Error('ENOENT: being renamed'), { code: 'ENOENT' });
      return real(p, o);
    }) as never);
    try {
      await retryTransient(() => fsp.rename(storage, `${storage}.deleting-0123abcd`)); // Windows: the waiter may have a file in it open
      expect(await run).toBe('ok');
      expect(failed).toBe(2);
    } finally {
      mkdir.mockRestore();
    }
    expect(existsSync(lock())).toBe(false);
  });

  test('a signal that cannot be written changes nothing for the waiter', async () => {
    hold();
    mkdirSync(signal()); // a folder in the way
    setTimeout(() => rmSync(lock(), { force: true }), 300);
    expect(await withSnapshotLock(storage, async () => 'ok', 3000)).toBe('ok');
  });

  test('lockWanted: only a fresh signal counts (not a missing, an old or a far-future one)', async () => {
    mkdirSync(storage, { recursive: true });
    expect(await lockWanted(storage)).toBe(false);
    writeFileSync(signal(), '1');
    expect(await lockWanted(storage)).toBe(true);
    for (const off of [-60_000, 3_600_000]) {
      const t = new Date(Date.now() + off);
      await fsp.utimes(signal(), t, t);
      expect(await lockWanted(storage)).toBe(false);
    }
  });
});
