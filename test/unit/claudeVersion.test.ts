import { spawn } from 'node:child_process';
import * as os from 'node:os';
import { describe, expect, test } from 'vitest';
import { claudeVersion, readCliVersion, TURN_END_MIN, turnEndSupported } from '../../src/install/claudeVersion';

describe('turnEndSupported', () => {
  test.each([
    [undefined, false],
    ['', false],
    ['2.1.334', false],
    ['2.0.999', false],
    ['2.1.335', true],
    ['2.1.354', true],
    ['2.2.0', true],
    ['3.0.0', true],
  ])('%s: %s', (version, want) => {
    expect(turnEndSupported(version)).toBe(want);
  });
  test('the minimum is the first version with the Interrupt hook', () => {
    expect(TURN_END_MIN).toBe('2.1.335');
  });
});

describe('the version of the Claude Code CLI', () => {
  const node = (code: string) => ({ command: process.execPath, prefixArgs: ['-e', code, '--'] });
  test('is read from --version', async () => {
    expect(await readCliVersion(node('console.log(process.argv[1] === "--version" ? "2.1.350 (Claude Code)" : "")'))).toBe('2.1.350');
  });
  test.each([
    ['an error', 'console.log("2.1.350"); process.exit(1)'],
    ['other output', 'console.log("hello")'],
  ])('unknown after %s', async (_, code) => {
    expect(await readCliVersion(node(code))).toBeUndefined();
  });
  test('unknown when the program does not exist', async () => {
    expect(await readCliVersion({ command: 'demo-program-that-is-not-there' })).toBeUndefined();
  });
  test('unknown after the time limit', async () => {
    expect(await readCliVersion(node('setTimeout(() => console.log("2.1.350"), 5000)'), { timeoutMs: 200 })).toBeUndefined();
  });
  test('never through a shell, and not from the project folder', async () => {
    let seen: { shell?: unknown; cwd?: unknown } = {};
    const spy = ((command: string, args: string[], opts: object) => {
      seen = opts;
      return spawn(command, args, opts);
    }) as typeof spawn;
    await readCliVersion(node('console.log("2.1.350")'), { spawn: spy });
    expect(seen).toMatchObject({ shell: false, cwd: os.homedir() });
  });
});

describe('the version that decides', () => {
  test('the extension wins and the CLI is not asked', async () => {
    let asked = 0;
    const cli = async () => (asked++, '1.0.0');
    expect(await claudeVersion('2.1.400', cli)).toBe('2.1.400');
    expect(asked).toBe(0);
    expect(await claudeVersion(undefined, cli)).toBe('1.0.0');
  });
  test('a CLI that fails counts as unknown', async () => {
    expect(await claudeVersion(undefined, async () => Promise.reject(new Error('x')))).toBeUndefined();
  });
});
