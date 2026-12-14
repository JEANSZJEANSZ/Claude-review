import { execSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, promises as fsp, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path, { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { runHook } from '../../src/hook/hook';
import { readState, writeState } from '../../src/hook/state';
import { baselinePath, storageDirFor } from '../../src/shared/paths';
import type { BaselineRecord } from '../../src/shared/types';

let proj: string;
let home: string;
let env: NodeJS.ProcessEnv;

// Bundled-hook test needs dist/hook.js: rebuild if missing or older than the source.
beforeAll(() => {
  const dist = 'dist/hook.js';
  if (!existsSync(dist) || statSync(dist).mtimeMs < statSync('src/hook/hook.ts').mtimeMs) {
    execSync('node esbuild.mjs', { stdio: 'ignore' });
  }
}, 60000);

beforeEach(async () => {
  proj = await fsp.mkdtemp(join(os.tmpdir(), 'cr-proj-'));
  home = await fsp.mkdtemp(join(os.tmpdir(), 'cr-home-'));
  env = { ...process.env, CLAUDE_REVIEW_HOME: home };
});
afterEach(async () => {
  for (const d of [proj, home]) await fsp.rm(d, { recursive: true, force: true });
});

function write(dir: string, rel: string, text: string): void {
  const p = join(dir, rel);
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, text);
}
function readBaseline(dir: string, rel: string): BaselineRecord {
  return JSON.parse(readFileSync(baselinePath(storageDirFor(dir, env), rel), 'utf8'));
}
const pre = ['--claude-review', 'PreToolUse'];

describe('runHook', () => {
  test('PreToolUse Edit captures baseline', async () => {
    write(proj, 'a.ts', 'x');
    await runHook(pre, JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: join(proj, 'a.ts') } }), { ...env, CLAUDE_PROJECT_DIR: proj });
    expect(readBaseline(proj, 'a.ts').content).toBe('x');
  });
  test('PreToolUse NotebookEdit uses notebook_path', async () => {
    write(proj, 'n.ipynb', 'nb');
    await runHook(pre, JSON.stringify({ tool_name: 'NotebookEdit', tool_input: { notebook_path: join(proj, 'n.ipynb') } }), { ...env, CLAUDE_PROJECT_DIR: proj });
    expect(readBaseline(proj, 'n.ipynb').content).toBe('nb');
  });
  test('falls back to json.cwd when env has no project dir', async () => {
    write(proj, 'a.ts', 'y');
    const e = { ...env };
    delete e.CLAUDE_PROJECT_DIR;
    await runHook(pre, JSON.stringify({ cwd: proj, tool_name: 'Write', tool_input: { file_path: 'a.ts' } }), e);
    expect(readBaseline(proj, 'a.ts').content).toBe('y');
  });
  test('PreToolUse Bash is ignored', async () => {
    await runHook(pre, JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' } }), { ...env, CLAUDE_PROJECT_DIR: proj });
    expect(existsSync(join(storageDirFor(proj, env), 'baselines'))).toBe(false);
  });
  test('a file deleted by the PowerShell tool (Windows) gets a baseline at Stop', async () => {
    const e = { ...env, CLAUDE_PROJECT_DIR: proj };
    write(proj, 'triangle.py', 'print(1)\n');
    await runHook(['--claude-review', 'UserPromptSubmit'], '{}', e);
    await runHook(pre, JSON.stringify({ tool_name: 'PowerShell', tool_input: { command: 'Remove-Item triangle.py' } }), e);
    expect((await readState(storageDirFor(proj, env))).snapshot).toBeTruthy();
    rmSync(join(proj, 'triangle.py'));
    await runHook(['--claude-review', 'Stop'], '{}', e);
    expect(readBaseline(proj, 'triangle.py').content).toBe('print(1)\n');
  }, 60_000);
  test('UserPromptSubmit then Stop toggles running', async () => {
    const e = { ...env, CLAUDE_PROJECT_DIR: proj };
    const dir = storageDirFor(proj, env);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ trackBash: false })); // state toggling only
    await runHook(['--claude-review', 'UserPromptSubmit'], '{}', e);
    expect((await readState(dir)).running).toBe(true);
    await runHook(['--claude-review', 'Stop'], '{}', e);
    expect((await readState(dir)).running).toBe(false);
  });
  test('unknown event logs to hook.log', async () => {
    await runHook(['--claude-review', 'Bogus'], '{}', { ...env, CLAUDE_PROJECT_DIR: proj });
    expect(readFileSync(join(storageDirFor(proj, env), 'hook.log'), 'utf8')).toContain('Bogus');
  });
  test('garbage stdin does not throw', async () => {
    await expect(runHook(pre, '{not json', env)).resolves.toBeUndefined();
  });
  test('garbage stdin with project dir env logs', async () => {
    await runHook(pre, '{not json', { ...env, CLAUDE_PROJECT_DIR: proj });
    expect(existsSync(join(storageDirFor(proj, env), 'hook.log'))).toBe(true);
  });
});

test('bundled hook exits 0 and prints nothing on garbage input', () => {
  const r = spawnSync('node', ['dist/hook.js', '--claude-review', 'PreToolUse'], { input: 'nope', env });
  expect(r.status).toBe(0);
  expect(r.stdout.toString()).toBe('');
});

test('bundled hook runs end to end', async () => {
  mkdirSync(storageDirFor(proj, env), { recursive: true });
  writeFileSync(join(storageDirFor(proj, env), 'config.json'), JSON.stringify({ trackBash: false }));
  const r = spawnSync('node', ['dist/hook.js', '--claude-review', 'UserPromptSubmit'], { input: '{}', env: { ...env, CLAUDE_PROJECT_DIR: proj } });
  expect(r.status).toBe(0);
  expect((await readState(storageDirFor(proj, env))).running).toBe(true);
});

describe('multi-folder routing', () => {
  let proj2: string;
  beforeEach(async () => {
    proj2 = await fsp.mkdtemp(join(os.tmpdir(), 'cr-proj2-'));
  });
  afterEach(async () => {
    await fsp.rm(proj2, { recursive: true, force: true });
  });
  const mark = (dir: string, siblings: string[], cfg?: object) => {
    const sd = storageDirFor(dir, env);
    mkdirSync(sd, { recursive: true });
    writeFileSync(join(sd, 'root.json'), JSON.stringify({ projectDir: dir, owners: { [String(process.pid)]: { siblings } } }));
    if (cfg) writeFileSync(join(sd, 'config.json'), JSON.stringify(cfg));
  };
  const ups = ['--claude-review', 'UserPromptSubmit'];
  const stop = ['--claude-review', 'Stop'];

  test('edit in another open folder is captured there, locks it, and Stop unlocks both', async () => {
    mark(proj, [proj, proj2], { trackBash: false });
    mark(proj2, [proj, proj2]);
    write(proj2, 'b.ts', 'bk');
    const e = { ...env, CLAUDE_PROJECT_DIR: proj };
    await runHook(ups, '{}', e);
    await runHook(pre, JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: join(proj2, 'b.ts') } }), e);
    expect(readBaseline(proj2, 'b.ts').content).toBe('bk');
    expect((await readState(storageDirFor(proj2, env))).running).toBe(true);
    expect((await readState(storageDirFor(proj, env))).linked).toEqual([storageDirFor(proj2, env)]);
    await runHook(stop, '{}', e);
    expect((await readState(storageDirFor(proj, env))).running).toBe(false);
    expect((await readState(storageDirFor(proj2, env))).running).toBe(false);
  });
  test('file outside every folder creates no storage dir and no link', async () => {
    mark(proj, [proj], { trackBash: false });
    write(proj2, 'x.ts', 'x');
    const e = { ...env, CLAUDE_PROJECT_DIR: proj };
    await runHook(ups, '{}', e);
    await runHook(pre, JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: join(proj2, 'x.ts') } }), e);
    expect(existsSync(storageDirFor(proj2, env))).toBe(false);
    expect((await readState(storageDirFor(proj, env))).linked).toBeUndefined();
  });
  test('Stop with a failing linked write still unlocks the session folder and the other linked folders', async () => {
    const proj3 = await fsp.mkdtemp(join(os.tmpdir(), 'cr-proj3-'));
    try {
      const sd = storageDirFor(proj, env);
      const good = storageDirFor(proj2, env);
      const good2 = storageDirFor(proj3, env);
      const bad = join(home, 'badlinked');
      await writeState(bad, true, undefined, undefined, sd);
      mkdirSync(join(bad, 'state.json.tmp')); // makes the next state write fail
      mark(proj, [proj], { trackBash: false });
      await writeState(good, true, undefined, undefined, sd);
      await writeState(good2, true, undefined, undefined, sd);
      await writeState(sd, true, undefined, [bad, good, good2]);
      await runHook(stop, '{}', { ...env, CLAUDE_PROJECT_DIR: proj });
      expect((await readState(sd)).running).toBe(false);
      expect((await readState(good)).running).toBe(false);
      expect((await readState(good2)).running).toBe(false);
      expect(readFileSync(join(sd, 'hook.log'), 'utf8')).toContain('unlock failed');
    } finally {
      await fsp.rm(proj3, { recursive: true, force: true });
    }
  });
  test('UserPromptSubmit unlocks leftover linked folders, clears links and logs projectDir', async () => {
    const sd = storageDirFor(proj, env);
    const other = storageDirFor(proj2, env);
    mark(proj, [proj], { trackBash: false });
    await writeState(other, true, undefined, undefined, sd);
    await writeState(sd, false, undefined, [other]);
    await runHook(ups, '{}', { ...env, CLAUDE_PROJECT_DIR: proj });
    expect((await readState(other)).running).toBe(false);
    const s = await readState(sd);
    expect(s.running).toBe(true);
    expect(s.linked).toBeUndefined();
    expect(readFileSync(join(sd, 'hook.log'), 'utf8')).toContain(`UserPromptSubmit projectDir=${proj}`);
  });
  test('state without linked (older versions) still reads and writes', async () => {
    const sd = storageDirFor(proj, env);
    mkdirSync(sd, { recursive: true });
    writeFileSync(join(sd, 'state.json'), JSON.stringify({ running: true, updatedAt: 'x', snapshot: 'abc' }));
    expect(await readState(sd)).toEqual({ running: true, updatedAt: 'x', snapshot: 'abc' });
    await writeState(sd, false);
    expect((await readState(sd)).linked).toBeUndefined();
  });
  test('owner folder running its own session is neither relocked nor unlocked by another session', async () => {
    mark(proj, [proj, proj2], { trackBash: false });
    mark(proj2, [proj, proj2]);
    write(proj2, 'b.ts', 'bk');
    const other = storageDirFor(proj2, env);
    await writeState(other, true, 'mysnap'); // proj2's own live session, no lockedBy
    const e = { ...env, CLAUDE_PROJECT_DIR: proj };
    await runHook(ups, '{}', e);
    await runHook(pre, JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: join(proj2, 'b.ts') } }), e);
    expect(readBaseline(proj2, 'b.ts').content).toBe('bk');
    expect((await readState(storageDirFor(proj, env))).linked).toBeUndefined();
    expect(await readState(other)).toMatchObject({ running: true, snapshot: 'mysnap' });
    await runHook(stop, '{}', e);
    expect(await readState(other)).toMatchObject({ running: true, snapshot: 'mysnap' });
  });
  test('routed lock records lockedBy; Stop and UserPromptSubmit only unlock folders this session locked', async () => {
    mark(proj, [proj, proj2], { trackBash: false });
    mark(proj2, [proj, proj2]);
    write(proj2, 'b.ts', 'bk');
    const sd = storageDirFor(proj, env);
    const other = storageDirFor(proj2, env);
    const e = { ...env, CLAUDE_PROJECT_DIR: proj };
    await runHook(ups, '{}', e);
    await runHook(pre, JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: join(proj2, 'b.ts') } }), e);
    expect((await readState(other)).lockedBy).toBe(sd);
    // another session takes over the lock before our Stop
    await writeState(other, true, undefined, undefined, 'someone-else');
    await runHook(stop, '{}', e);
    expect((await readState(other)).running).toBe(true);
    await runHook(ups, '{}', e);
    expect((await readState(other)).running).toBe(true);
    await writeState(other, true, undefined, undefined, sd);
    await writeState(sd, true, undefined, [other], undefined);
    await runHook(ups, '{}', e);
    expect((await readState(other)).running).toBe(false);
  });
  test('Stop keeps the session linked list until every linked folder is done', async () => {
    const sd = storageDirFor(proj, env);
    const l1 = storageDirFor(proj2, env);
    mark(proj, [proj], { trackBash: false });
    await writeState(l1, true, undefined, undefined, sd);
    await writeState(sd, true, undefined, [l1]);
    // a linked unlock that fails must not lose the record of the others: simulate by observing the final clear
    await runHook(stop, '{}', { ...env, CLAUDE_PROJECT_DIR: proj });
    const s = await readState(sd);
    expect(s.running).toBe(false);
    expect(s.linked).toBeUndefined();
    expect((await readState(l1)).running).toBe(false);
  });
  test('first shell call snapshots sibling folders; Stop fills their baselines and unlocks them', async () => {
    mark(proj, [proj, proj2]);
    mark(proj2, [proj, proj2]);
    write(proj, 'a.txt', 'a');
    write(proj2, 'gone.txt', 'was here\n');
    const e = { ...env, CLAUDE_PROJECT_DIR: proj };
    await runHook(ups, '{}', e);
    await runHook(pre, JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'rm' } }), e);
    const other = storageDirFor(proj2, env);
    expect((await readState(other)).snapshot).toBeTruthy();
    expect((await readState(other)).running).toBe(true);
    expect((await readState(storageDirFor(proj, env))).linked).toEqual([other]);
    rmSync(join(proj2, 'gone.txt'));
    await runHook(stop, '{}', e);
    expect(readBaseline(proj2, 'gone.txt').content).toBe('was here\n');
    expect((await readState(other)).running).toBe(false);
    expect((await readState(storageDirFor(proj, env))).running).toBe(false);
  }, 60_000);
  test('sibling with trackBash off is not snapshotted or linked', async () => {
    mark(proj, [proj, proj2]);
    mark(proj2, [proj, proj2], { trackBash: false });
    write(proj, 'a.txt', 'a');
    const e = { ...env, CLAUDE_PROJECT_DIR: proj };
    await runHook(ups, '{}', e);
    await runHook(pre, JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' } }), e);
    expect((await readState(storageDirFor(proj, env))).linked).toBeUndefined();
    expect((await readState(storageDirFor(proj2, env))).running).toBe(false);
  }, 60_000);
});
