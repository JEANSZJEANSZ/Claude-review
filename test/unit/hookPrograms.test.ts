import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runHook } from '../../src/hook/hook';
import { spawnWarmWrapper } from '../../src/hook/shadow';
import { baselinePath, storageDirFor } from '../../src/shared/paths';

let tmp: string;
let project: string;
let env: NodeJS.ProcessEnv;
const VAR = 'NoDefaultCurrentDirectoryInExePath';
const before = process.env[VAR];
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cr-programs-')));
  project = path.join(tmp, 'demo-workspace');
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, 'a.txt'), 'before');
  env = { CLAUDE_REVIEW_HOME: path.join(tmp, 'storage') };
  delete process.env[VAR];
});
afterEach(() => {
  if (before === undefined) delete process.env[VAR];
  else process.env[VAR] = before;
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
});

const run = (event: string, extra: object = {}) => runHook(['--claude-review', event], JSON.stringify({ session_id: 's', cwd: project, ...extra }), env);
const shell = { tool_name: 'Bash', tool_use_id: 'c1', tool_input: { command: 'x' } };

async function shellChange(): Promise<void> {
  await run('PreToolUse', shell);
  fs.writeFileSync(path.join(project, 'a.txt'), 'after');
  await run('PostToolUse', shell);
}

describe('git', () => {
  it('is started by its full path, also without the variable, which Node 18 and 20 ignore', async () => {
    const started: string[] = [];
    const storage = path.join(tmp, 'storage', 'demo');
    fs.mkdirSync(storage, { recursive: true });
    vi.resetModules();
    vi.doMock('node:child_process', async (original) => {
      const real = await original<typeof import('node:child_process')>();
      return {
        ...real,
        execFile: (file: string, ...rest: unknown[]) => (started.push(file), (real.execFile as (...a: unknown[]) => unknown)(file, ...rest)),
        spawn: (file: string, ...rest: unknown[]) => (started.push(file), (real.spawn as (...a: unknown[]) => unknown)(file, ...rest)),
      };
    });
    try {
      const { snapshot } = await import('../../src/hook/shadow');
      expect(await snapshot(project, storage, {})).toBeDefined();
    } finally {
      vi.doUnmock('node:child_process');
      vi.resetModules();
    }
    expect(started.length).toBeGreaterThan(0);
    expect(started.filter((f) => !path.isAbsolute(f))).toEqual([]);
  });
});

describe('programs the hook starts', () => {
  it.runIf(process.platform === 'win32')('a git.exe inside the project is not started', async () => {
    fs.copyFileSync(process.execPath, path.join(project, 'git.exe'));
    const cwd = process.cwd();
    process.chdir(project); // Claude Code runs a hook there
    try {
      await run('UserPromptSubmit', { prompt: 'p' });
      await shellChange();
    } finally {
      process.chdir(cwd);
    }
    expect(fs.existsSync(baselinePath(storageDirFor(project, env), 'a.txt'))).toBe(true);
  });

  it('a file monitor named in the settings of a shadow repository is not started', async () => {
    await run('UserPromptSubmit', { prompt: 'p' });
    await run('PreToolUse', shell);
    await run('PostToolUse', shell);
    const marker = path.join(tmp, 'started').replace(/\\/g, '/');
    const config = path.join(storageDirFor(project, env), 'shadow.git', 'config');
    fs.appendFileSync(config, `[core]\n\tfsmonitor = "echo x > '${marker}'; false"\n`);
    await shellChange();
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.existsSync(baselinePath(storageDirFor(project, env), 'a.txt'))).toBe(true);
  });
});

describe.runIf(process.platform === 'win32')('the detached warm-up', () => {
  it('does not start a git.exe inside the project either', async () => {
    await run('Stop'); // the hook has started: the variable it sets goes on to what it starts
    fs.copyFileSync(process.execPath, path.join(project, 'git.exe'));
    const marker = path.join(tmp, 'ran');
    const cwd = process.cwd();
    process.chdir(project);
    try {
      spawnWarmWrapper('git', ['config', '--file', marker, 'demo.key', 'value'], { ...process.env }, path.join(tmp, 'warm.json'));
      for (let i = 0; i < 100 && !fs.existsSync(marker); i++) await new Promise((r) => setTimeout(r, 100));
      await new Promise((r) => setTimeout(r, 500)); // let the wrapper end before the folder goes
    } finally {
      process.chdir(cwd);
    }
    expect(fs.existsSync(marker)).toBe(true);
  });
});
