import { execFileSync } from 'node:child_process';
import { mkdirSync, promises as fsp, readFileSync, writeFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path, { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { captureBaseline } from '../../src/hook/capture';
import { runHook } from '../../src/hook/hook';
import { fillBaselinesFromSnapshot, snapshot } from '../../src/hook/shadow';
import { readState } from '../../src/hook/state';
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

describe('hook integration', () => {
  const run = (event: string, e: NodeJS.ProcessEnv = env) =>
    runHook(['--claude-review', event], JSON.stringify({}), { ...e, CLAUDE_PROJECT_DIR: proj });

  gitTest('UserPromptSubmit stores snapshot; Stop fills baselines then unlocks', async () => {
    write('a.ts', 'foo');
    await run('UserPromptSubmit');
    const st = await readState(storage);
    expect(st.running).toBe(true);
    expect(st.snapshot).toMatch(/^[0-9a-f]{40}$/);
    write('a.ts', 'bar');
    await run('Stop');
    expect((await readState(storage)).running).toBe(false);
    expect(baseline('a.ts')!.content).toBe('foo');
  });

  gitTest('config trackBash:false disables snapshot', async () => {
    write('a.ts', 'foo');
    await fsp.mkdir(storage, { recursive: true });
    writeFileSync(join(storage, 'config.json'), JSON.stringify({ trackBash: false }));
    await run('UserPromptSubmit');
    expect((await readState(storage)).snapshot).toBeUndefined();
    expect(existsSync(join(storage, 'shadow.git'))).toBe(false);
  });
});
