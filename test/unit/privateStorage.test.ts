import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runHook } from '../../src/hook/hook';
import { type ModeFs, pathEnv, protectStorage, storageDirFor } from '../../src/shared/paths';

let tmp: string;
const platform = pathEnv.platform;
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cr-mode-')));
});
afterEach(() => {
  pathEnv.platform = platform;
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
});

/** Folders with their modes; `links` are symbolic links. */
function fake(modes: Record<string, number>, links: string[] = [], fail = false) {
  const made: string[] = [];
  const chmods: [string, number][] = [];
  const ops: ModeFs = {
    lstat: (p) => {
      if (links.includes(p)) return { isDirectory: () => false, mode: 0o120777 };
      if (!(p in modes)) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
      return { isDirectory: () => true, mode: 0o40000 | modes[p] };
    },
    mkdir: (p, mode) => {
      made.push(p);
      modes[p] ??= mode;
    },
    chmod: (p, mode) => {
      if (fail) throw Object.assign(new Error('nope'), { code: 'EPERM' });
      chmods.push([p, mode]);
      modes[p] = mode;
    },
  };
  return { ops, made, chmods };
}

const root = path.join('demo', 'storage');
const one = path.join(root, '0123456789abcdef');

describe('protectStorage', () => {
  it('makes new folders for the owner only', () => {
    pathEnv.platform = 'linux';
    const f = fake({});
    expect(protectStorage(root, [one], { create: true, fs: f.ops })).toEqual([]);
    expect(f.made).toEqual([root, one]);
    expect(f.chmods).toEqual([]);
  });
  it('closes existing folders, once', () => {
    pathEnv.platform = 'darwin';
    const f = fake({ [root]: 0o755, [one]: 0o775 });
    protectStorage(root, [one], { fs: f.ops });
    protectStorage(root, [one], { fs: f.ops });
    expect(f.chmods).toEqual([[root, 0o700], [one, 0o700]]);
  });
  it('creates nothing unless asked', () => {
    pathEnv.platform = 'linux';
    const f = fake({});
    expect(protectStorage(root, [one], { fs: f.ops })).toEqual([]);
    expect(f.made).toEqual([]);
  });
  it('does not follow a link', () => {
    pathEnv.platform = 'linux';
    const f = fake({ [one]: 0o755 }, [root]);
    protectStorage(root, [one], { fs: f.ops });
    expect(f.chmods).toEqual([[one, 0o700]]);
  });
  it('leaves folders outside the storage root alone', () => {
    pathEnv.platform = 'linux';
    const f = fake({ [root]: 0o700, demo: 0o755 });
    protectStorage(root, ['demo', path.join(root, '..', 'elsewhere')], { create: true, fs: f.ops });
    expect(f.chmods).toEqual([]);
    expect(f.made).toEqual([]);
  });
  it('reports a failure and goes on', () => {
    pathEnv.platform = 'linux';
    const f = fake({ [root]: 0o755 }, [], true);
    expect(protectStorage(root, [], { fs: f.ops })).toEqual([expect.stringContaining('EPERM')]);
  });
  it('does nothing on Windows', () => {
    pathEnv.platform = 'win32';
    const f = fake({ [root]: 0o755 });
    protectStorage(root, [one], { create: true, fs: f.ops });
    expect([f.made, f.chmods]).toEqual([[], []]);
  });
});

describe.skipIf(process.platform === 'win32')('the hook', () => {
  it('leaves the storage readable by its owner only', async () => {
    const project = path.join(tmp, 'demo-workspace');
    fs.mkdirSync(project);
    const env = { CLAUDE_REVIEW_HOME: path.join(tmp, 'storage') };
    fs.mkdirSync(env.CLAUDE_REVIEW_HOME, { mode: 0o755 });
    await runHook(['--claude-review', 'UserPromptSubmit'], JSON.stringify({ session_id: 's', cwd: project }), env);
    expect(fs.statSync(env.CLAUDE_REVIEW_HOME).mode & 0o777).toBe(0o700);
    expect(fs.statSync(storageDirFor(project, env)).mode & 0o777).toBe(0o700);
    expect(fs.statSync(project).mode & 0o077).not.toBe(0);
  });
});
