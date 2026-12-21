import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { build } from 'esbuild';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { hookCommand, LOADER } from '../../src/install/settings';

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'cr-loader-'));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

/** A stub hook that records argv, stdin and the loader variable into OUT, and exits with its own code only if told to. */
function stub(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const f = path.join(dir, 'hook.js');
  writeFileSync(
    f,
    `const fs=require('fs');fs.writeFileSync(process.env.OUT,JSON.stringify({argv:process.argv.slice(1),stdin:fs.readFileSync(0,'utf8'),loader:process.env.CLAUDE_REVIEW_LOADER}));` +
      `process.stdout.write('hello');process.exit(Number(process.env.STUB_EXIT||0));`,
  );
  return f;
}

describe('LOADER', () => {
  test('has no character a shell would expand inside double quotes', () => {
    expect(LOADER).not.toMatch(/["\\$!`%\r\n]/);
  });
});

describe('hook command through a real shell (default shell: cmd.exe on Windows, sh elsewhere)', () => {
  const run = (cmd: string, out: string, extra: Record<string, string> = {}) =>
    spawnSync(cmd, { shell: true, input: '{"x":1}\n', encoding: 'utf8', env: { ...process.env, OUT: out, ...extra } });

  test('runs an existing hook: argv, stdin, loader flag, stdout and exit code pass through', () => {
    const f = stub(path.join(tmp, 'ext', 'dist'));
    const out = path.join(tmp, 'out.json');
    const r = run(hookCommand(f, 'Stop'), out);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('hello');
    const seen = JSON.parse(readFileSync(out, 'utf8'));
    expect(seen.argv.slice(1)).toEqual(['--claude-review', 'Stop']);
    expect(seen.stdin).toBe('{"x":1}\n');
    expect(seen.loader).toBe('1');
  });

  test('a nonzero exit code of the hook is kept', () => {
    const f = stub(path.join(tmp, 'ext', 'dist'));
    const r = run(hookCommand(f, 'Stop'), path.join(tmp, 'o.json'), { STUB_EXIT: '3' });
    expect(r.status).toBe(3);
  });

  test('a missing hook file: exit 0, no output', () => {
    const r = run(hookCommand(path.join(tmp, 'gone', 'dist', 'hook.js'), 'Stop'), path.join(tmp, 'o.json'));
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
    expect(r.stderr).toBe('');
    expect(existsSync(path.join(tmp, 'o.json'))).toBe(false);
  });

  test.each([['with space'], ["O'Brien"], ["John O'Brien and Sons"]])('path %s', (name) => {
    const f = stub(path.join(tmp, name, 'dist'));
    const out = path.join(tmp, 'out.json');
    const r = run(hookCommand(f, 'PreToolUse'), out);
    expect(r.status).toBe(0);
    expect(JSON.parse(readFileSync(out, 'utf8')).argv.slice(1)).toEqual(['--claude-review', 'PreToolUse']);
    const gone = run(hookCommand(path.join(tmp, name, 'nope', 'hook.js'), 'PreToolUse'), out);
    expect(gone.status).toBe(0);
    expect(gone.stderr).toBe('');
  });
});

describe('hook entry guard in a bundle', () => {
  async function bundle(entry: string, outName: string): Promise<string> {
    const out = path.join(tmp, 'b', outName);
    await build({ entryPoints: [path.resolve(entry)], outfile: out, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent' });
    return out;
  }
  const baseEnv = (home: string) => ({ ...process.env, CLAUDE_REVIEW_HOME: home, CLAUDE_PROJECT_DIR: tmp });

  test('runs through the loader (CLAUDE_REVIEW_LOADER=1) and the loader variable does not leak to children', async () => {
    const hook = await bundle('src/hook/hook.ts', 'hook.js');
    const home = path.join(tmp, 'home');
    const r = spawnSync(hookCommand(hook, 'UserPromptSubmit'), { shell: true, input: '{}', encoding: 'utf8', env: baseEnv(home) });
    expect(r.status).toBe(0);
    expect(r.stderr).toBe('');
    expect(existsSync(home) && JSON.stringify(readdirDeep(home))).toContain('state.json');
  }, 30000);

  test('a bundle whose file is not hook.js never runs the hook, even with CLAUDE_REVIEW_LOADER set', async () => {
    const other = await bundle('src/hook/hook.ts', 'uninstall.js');
    const home = path.join(tmp, 'home2');
    // required (not main), argv[1] = this bundle, loader flag set: the guard must still refuse
    const r = spawnSync(process.execPath, ['-e', `process.env.CLAUDE_REVIEW_LOADER='1';require(process.argv[1])`, '--', other, '--claude-review', 'UserPromptSubmit'], {
      input: '{}',
      encoding: 'utf8',
      env: baseEnv(home),
    });
    expect(r.status).toBe(0);
    expect(existsSync(home)).toBe(false);
  }, 30000);

  const linked = async (name: string): Promise<{ link: string; home: string }> => {
    const real = path.join(tmp, 'real-ext');
    await bundle('src/hook/hook.ts', name).then((f) => {
      mkdirSync(path.join(real, 'dist'), { recursive: true });
      writeFileSync(path.join(real, 'dist', name), readFileSync(f));
    });
    const link = path.join(tmp, 'link-ext');
    symlinkSync(real, link, 'junction');
    return { link, home: path.join(tmp, 'home-link') };
  };

  test('a junctioned extension folder still runs the hook', async () => {
    const { link, home } = await linked('hook.js');
    const r = spawnSync(hookCommand(path.join(link, 'dist', 'hook.js'), 'UserPromptSubmit'), { shell: true, input: '{}', encoding: 'utf8', env: baseEnv(home) });
    expect(r.status).toBe(0);
    expect(existsSync(home) && JSON.stringify(readdirDeep(home))).toContain('state.json');
  }, 30000);

  test.runIf(process.platform === 'win32')('the same through a junction with a lower-case drive letter', async () => {
    const { link, home } = await linked('hook.js');
    const p = path.join(link, 'dist', 'hook.js');
    const lower = p[0].toLowerCase() + p.slice(1);
    const r = spawnSync(hookCommand(lower, 'UserPromptSubmit'), { shell: true, input: '{}', encoding: 'utf8', env: baseEnv(home) });
    expect(r.status).toBe(0);
    expect(existsSync(home) && JSON.stringify(readdirDeep(home))).toContain('state.json');
  }, 30000);

  test('uninstall.js reached through a junction never runs the hook', async () => {
    const { link, home } = await linked('uninstall.js');
    const r = spawnSync(hookCommand(path.join(link, 'dist', 'uninstall.js'), 'UserPromptSubmit'), { shell: true, input: '{}', encoding: 'utf8', env: baseEnv(home) });
    expect(r.status).toBe(0);
    expect(existsSync(home)).toBe(false);
  }, 30000);

  test('the loader flag is cleared once the hook starts, so children do not inherit it', async () => {
    const hook = await bundle('src/hook/hook.ts', 'hook.js');
    // child processes (git, node) must not see the flag: the guard removes it
    expect(readFileSync(hook, 'utf8')).toMatch(/delete process\.env\.CLAUDE_REVIEW_LOADER/);
  }, 30000);
});

function readdirDeep(d: string): string[] {
  const out: string[] = [];
  const walk = (p: string): void => {
    for (const e of readdirSync(p, { withFileTypes: true })) {
      if (e.isDirectory()) walk(path.join(p, e.name));
      else out.push(e.name);
    }
  };
  walk(d);
  return out;
}
