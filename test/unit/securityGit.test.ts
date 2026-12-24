// A downloaded project must not get its own programs run by the git calls made for a commit message.
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync, utimesSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { collectDiff, runGit } from '../../src/commitMsg/diffInput';
import { whichOnPath } from '../../src/commitMsg/which';

let repo: string;
const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' }).toString();
const put = (rel: string, text: string) => writeFileSync(path.join(repo, rel), text);
const ran = () => existsSync(path.join(repo, 'ran.txt'));
/** A program as git config names it: run by git's shell, at the top of the work tree. */
const PROBE = 'echo x >>ran.txt';

beforeEach(() => {
  repo = mkdtempSync(path.join(os.tmpdir(), 'cr-sec-repo-'));
  git('init', '-q');
  git('config', 'user.name', 'demo');
  git('config', 'user.email', 'demo@example.invalid');
  git('config', 'core.autocrlf', 'false');
  put('a.demo', 'one\n');
  git('add', '.');
  git('commit', '-qm', 'first');
});
afterEach(() => rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

/** An unstaged change that git cannot tell from the file's time and size alone. */
function change(): void {
  put('a.demo', 'two\n');
  utimesSync(path.join(repo, 'a.demo'), new Date(), new Date(Date.now() - 60_000));
}

describe('git config of the project', { timeout: 60_000 }, () => {
  test('core.fsmonitor is not run', async () => {
    change();
    git('config', 'core.fsmonitor', `${PROBE}; false`);
    await collectDiff(repo);
    expect(ran()).toBe(false);
  });

  test('a textconv program is not run', async () => {
    put('.gitattributes', '*.demo diff=demo\n');
    git('config', 'diff.demo.textconv', `${PROBE}; cat`);
    change();
    const d = await collectDiff(repo);
    expect(ran()).toBe(false);
    expect(d?.diff).toContain('+two');
  });

  test('a filter of the project is not run', async () => {
    put('.gitattributes', '*.demo filter=de.mo\n');
    git('config', 'filter.de.mo.clean', `${PROBE}; cat`);
    git('config', 'filter.de.mo.required', 'true');
    change();
    const d = await collectDiff(repo);
    expect(ran()).toBe(false);
    expect(d?.diff).toContain('+two');
  });

  test('a filter from a file that the config includes is not run', async () => {
    put('.gitattributes', '*.demo filter=inc\n');
    put('extra.cfg', `[filter "inc"]\n\tclean = "${PROBE}; cat"\n`);
    git('config', 'include.path', '../extra.cfg');
    change();
    await collectDiff(repo);
    expect(ran()).toBe(false);
  });

  test('a filter whose name cannot be overridden stops the run', async () => {
    put('.gitattributes', '*.demo filter=a=b\n');
    appendFileSync(path.join(repo, '.git', 'config'), `[filter "a=b"]\n\tclean = "${PROBE}; cat"\n`);
    change();
    await expect(collectDiff(repo)).rejects.toThrow(/runs a program/);
    expect(ran()).toBe(false);
  });

  test('a hook of the project is not run', async () => {
    put('.git/hooks/post-index-change', `#!/bin/sh\n${PROBE}\n`);
    execFileSync('git', ['update-index', '-q', '--refresh'], { cwd: repo, stdio: 'ignore' });
    rmSync(path.join(repo, 'ran.txt'), { force: true });
    utimesSync(path.join(repo, 'a.demo'), new Date(), new Date(Date.now() - 120_000));
    await collectDiff(repo);
    expect(ran()).toBe(false);
  });
});

describe('where git is looked up', () => {
  test('a relative PATH entry is not used', () => {
    const name = 'demo-tool';
    put(name, '');
    chmodSync(path.join(repo, name), 0o755);
    const before = process.env.PATH;
    const cwd = process.cwd();
    try {
      process.chdir(repo);
      process.env.PATH = '.';
      expect(whichOnPath(name)).toBeUndefined();
      process.env.PATH = repo;
      expect(whichOnPath(name)).toBe(path.join(repo, name));
    } finally {
      process.env.PATH = before;
      process.chdir(cwd);
    }
  });

  test.runIf(process.platform === 'win32')('a git.exe inside the project is not started', { timeout: 60_000 }, async () => {
    copyFileSync(process.execPath, path.join(repo, 'git.exe')); // stands for any program the project brings
    // Claude Code sets this for what it starts; VS Code started by the user does not have it.
    const before = process.env.NoDefaultCurrentDirectoryInExePath;
    delete process.env.NoDefaultCurrentDirectoryInExePath;
    try {
      expect(await runGit(repo)(['--version'])).toMatch(/^git version /);
    } finally {
      if (before !== undefined) process.env.NoDefaultCurrentDirectoryInExePath = before;
    }
  });
});
