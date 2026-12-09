import { execSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, promises as fsp, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path, { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { runHook } from '../../src/hook/hook';
import { readState } from '../../src/hook/state';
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
