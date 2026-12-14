import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, promises as fsp, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import os from 'node:os';
import path, { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { captureBaseline } from '../../src/hook/capture';
import { runHook } from '../../src/hook/hook';
import { findNestedRepos, fillBaselinesFromSnapshot, parseCatBatch, snapshot, snapshotAll, withSnapshotLock } from '../../src/hook/shadow';
import { readState, writeState } from '../../src/hook/state';
import { baselinePath, storageDirFor } from '../../src/shared/paths';
import type { BaselineRecord } from '../../src/shared/types';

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
    expect(await fillBaselinesFromSnapshot(proj, storage, sha!)).toBe(1);
    const b = baseline('a.ts')!;
    expect(b.existed).toBe(true);
    expect(b.content).toBe('foo\r\nline2\r\n');
  });

  gitTest('new file gets existed:false baseline', async () => {
    write('a.ts', 'x');
    const sha = await snapshot(proj, storage);
    write('gen/new.ts', 'generated');
    expect(await fillBaselinesFromSnapshot(proj, storage, sha!)).toBe(1);
    expect(baseline('gen/new.ts')!.existed).toBe(false);
  });

  gitTest('rm gives baseline with original content (deleted)', async () => {
    write('a.ts', 'keep me');
    const sha = await snapshot(proj, storage);
    await fsp.rm(join(proj, 'a.ts'));
    expect(await fillBaselinesFromSnapshot(proj, storage, sha!)).toBe(1);
    expect(baseline('a.ts')!.content).toBe('keep me');
  });

  gitTest('mv shows as delete plus add', async () => {
    write('old.ts', 'same');
    const sha = await snapshot(proj, storage);
    await fsp.rename(join(proj, 'old.ts'), join(proj, 'new.ts'));
    expect(await fillBaselinesFromSnapshot(proj, storage, sha!)).toBe(2);
    expect(baseline('old.ts')!.existed).toBe(true);
    expect(baseline('new.ts')!.existed).toBe(false);
  });

  gitTest('existing PreToolUse baseline wins', async () => {
    write('a.ts', 'v0');
    const sha = await snapshot(proj, storage);
    await captureBaseline(proj, 'a.ts', env);
    write('a.ts', 'v1');
    expect(await fillBaselinesFromSnapshot(proj, storage, sha!)).toBe(0);
    expect(baseline('a.ts')!.content).toBe('v0');
  });

  gitTest('binary file baseline is base64 of raw bytes', async () => {
    const bin = Buffer.from([0, 1, 2, 255, 0, 10, 13]);
    write('b.bin', bin);
    const sha = await snapshot(proj, storage);
    write('b.bin', Buffer.from([9, 9, 0]));
    await fillBaselinesFromSnapshot(proj, storage, sha!);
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
    expect(await fillBaselinesFromSnapshot(proj, storage, sha!)).toBe(0);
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
    expect(await fillBaselinesFromSnapshot(proj, storage, 'abc', { gitPath: 'definitely-not-a-git-binary' })).toBe(0);
  });

  gitTest('file cap skips snapshot', async () => {
    write('a.ts', '1');
    write('b.ts', '2');
    const logs: string[] = [];
    expect(await snapshot(proj, storage, { maxFiles: 1, log: (m) => logs.push(m) })).toBeUndefined();
    expect(logs.join()).toMatch(/files/);
  });
});

describe('shadow robustness', () => {
  gitTest('nested repo without a commit does not break snapshot or fill', async () => {
    write('a.ts', 'x');
    execFileSync('git', ['init', '-q', join(proj, 'sub')]);
    write('sub/f.txt', 'inner');
    const sha = await snapshot(proj, storage);
    expect(sha).toBeDefined();
    write('a.ts', 'y');
    write('sub/f.txt', 'inner2');
    expect(await fillBaselinesFromSnapshot(proj, storage, sha!)).toBe(1);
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
    expect(await fillBaselinesFromSnapshot(proj, storage, sha!, { log: (m) => logs.push(m) })).toBe(1);
    expect(baseline('b.ts')!.content).toBe('b0');
  });

  gitTest('many modified files are filled via batched reads', async () => {
    for (let i = 0; i < 40; i++) write(`d/f${i}.ts`, `v0-${i}`);
    const sha = await snapshot(proj, storage);
    for (let i = 0; i < 40; i++) write(`d/f${i}.ts`, `v1-${i}`);
    expect(await fillBaselinesFromSnapshot(proj, storage, sha!)).toBe(40);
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
    expect(await fillBaselinesFromSnapshot(proj, storage, sha!, { fillBudgetMs: -1, log: (m) => logs.push(m) })).toBe(0);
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
  const ev = (event: string, tool?: string, e: NodeJS.ProcessEnv = env) =>
    runHook(['--claude-review', event], JSON.stringify(tool ? { tool_name: tool, tool_input: { command: 'sed -i s/a/b/ a.ts' } } : {}), {
      ...e,
      CLAUDE_PROJECT_DIR: proj,
    });

  gitTest('snapshot is lazy: first Bash PreToolUse takes it, later ones do nothing, Stop fills and unlocks', async () => {
    write('a.ts', 'foo');
    await ev('UserPromptSubmit');
    expect((await readState(storage)).snapshot).toBeUndefined();
    expect(existsSync(join(storage, 'shadow.git'))).toBe(false);
    await ev('PreToolUse', 'Bash');
    const st = await readState(storage);
    expect(st.running).toBe(true);
    expect(st.snapshot).toMatch(/^[0-9a-f]{40}$/);
    write('a.ts', 'bar');
    await ev('PreToolUse', 'Bash'); // must not move the snapshot
    expect((await readState(storage)).snapshot).toBe(st.snapshot);
    expect(baseline('a.ts')).toBeUndefined(); // Bash PreToolUse creates no per-file baseline
    await ev('Stop');
    expect((await readState(storage)).running).toBe(false);
    expect(baseline('a.ts')!.content).toBe('foo');
  });

  gitTest('parallel Bash PreToolUse calls keep the first snapshot', async () => {
    write('a.ts', 'foo');
    await ev('UserPromptSubmit');
    const first = ev('PreToolUse', 'Bash');
    const second = ev('PreToolUse', 'Bash');
    const third = ev('PreToolUse', 'Bash');
    await Promise.all([first, second, third]);
    const sha = (await readState(storage)).snapshot;
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    write('a.ts', 'bar');
    await ev('PreToolUse', 'Bash');
    expect((await readState(storage)).snapshot).toBe(sha);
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
    expect((await readState(storage)).snapshot).toBeDefined();
    await ev('Stop');
    await ev('UserPromptSubmit');
    expect((await readState(storage)).snapshot).toBeUndefined();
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
    expect((await readState(storage)).snapshot).toBeUndefined();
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
    expect((await readState(storage)).snapshot).toBeUndefined();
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
    const state = await readState(st);
    expect(state.snapshot).toMatch(/^[0-9a-f]{40}$/);
    expect(Object.keys(state.nestedSnapshots ?? {}).sort()).toEqual([BE, FE]);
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
    expect(await fillBaselinesFromSnapshot(proj, storage, snap!.tree, {}, snap!.nested)).toBe(2);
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

  gitTest('findNestedRepos skips heavy dirs, does not descend into repos, is depth bounded', async () => {
    initRepo('one', { 'x.txt': '1' });
    initRepo('one/inner', { 'y.txt': '1' });
    mkdirSync(join(proj, 'node_modules', 'pkg', '.git'), { recursive: true });
    mkdirSync(join(proj, 'a', 'b', 'c', '.git'), { recursive: true });
    mkdirSync(join(proj, 'a', 'b', 'c', 'd', 'e', '.git'), { recursive: true });
    mkdirSync(join(proj, 'gitfile'), { recursive: true });
    write('gitfile/.git', 'gitdir: elsewhere');
    expect(await findNestedRepos(proj)).toEqual(['a/b/c', 'gitfile', 'one']);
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

  gitTest('snapshot stores the nested repo list in state and Stop reuses it without scanning', async () => {
    setup();
    const root = join(proj, NP);
    const st = storageDirFor(root, env);
    await hookEv('UserPromptSubmit');
    await hookEv('PreToolUse', 'Bash');
    expect((await readState(st)).nestedRepos).toEqual([BE, FE]);
    initRepo(`${NP}/Added_Later`, { 'z.txt': 'z0' }); // appears after the snapshot
    write(`${NP}/${BE}/src/a.cs`, 'a1');
    const spy = vi.spyOn(fsp, 'readdir');
    try {
      await hookEv('Stop');
      expect(spy.mock.calls.some((c) => String(c[0]).startsWith(root))).toBe(false);
    } finally {
      spy.mockRestore();
    }
    expect(existsSync(baselinePath(st, `${BE}/src/a.cs`))).toBe(true);
    expect(existsSync(baselinePath(st, 'Added_Later/z.txt'))).toBe(false);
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
      await snapshot(proj, storage, { snapshotBudgetMs: budget });
      expect(existsSync(lock)).toBe(false);
    }
    expect(await snapshot(proj, storage)).toBeDefined();
    expect(existsSync(lock)).toBe(false);
  });
});
