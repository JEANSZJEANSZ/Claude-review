import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { findProgram, realGit } from '../../src/commitMsg/which';

let root: string;
beforeEach(() => (root = mkdtempSync(path.join(os.tmpdir(), 'cr-git-'))));
afterEach(() => rmSync(root, { recursive: true, force: true }));
const put = (...parts: string[]) => {
  const file = path.join(root, ...parts);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, '');
  return file;
};

test.each([['cmd', 'mingw64'], ['bin', 'mingw64'], ['cmd', 'clangarm64'], ['cmd', 'mingw32']])('the starter in %s leads to the git in %s', (starter, system) => {
  const file = put(starter, 'git.exe');
  const inner = put(system, 'bin', 'git.exe');
  expect(realGit(file, 'win32')).toBe(inner);
  expect(realGit(inner, 'win32')).toBe(inner);
  expect(realGit(file, 'linux')).toBe(file);
});

test('another git for Windows (a package manager shim, a single file) is used as it is', () => {
  const shim = put('shims', 'git.exe');
  const alone = put('cmd', 'git.exe');
  expect(realGit(shim, 'win32')).toBe(shim);
  expect(realGit(alone, 'win32')).toBe(alone);
});

test('the git of this machine runs', async () => {
  const git = realGit(findProgram('git')!);
  expect(existsSync(git)).toBe(true);
  const out = await new Promise<string>((resolve, reject) => execFile(git, ['--version'], (e, stdout) => (e ? reject(e) : resolve(stdout))));
  expect(out).toMatch(/^git version \d/);
});
