import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, promises as fsp, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path, { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { runHook } from '../../src/hook/hook';
import { readState } from '../../src/hook/state';
import { editorSaveSkip, nextUserSaves, readUserSaves, recordUserSave, USER_SAVES_CAP, userSavesPath } from '../../src/hook/userSaves';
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
  proj = await fsp.mkdtemp(join(os.tmpdir(), 'cr-saves-proj-'));
  home = await fsp.mkdtemp(join(os.tmpdir(), 'cr-saves-home-'));
  env = { ...process.env, CLAUDE_REVIEW_HOME: home };
  storage = storageDirFor(proj, env);
});
afterEach(async () => {
  for (const d of [proj, home]) await fsp.rm(d, { recursive: true, force: true });
});

describe('user-saves helpers', () => {
  test('nextUserSaves records every save, running or not (the window start time decides later)', () => {
    expect(nextUserSaves([], 'a.txt', 5)).toEqual([{ relPath: 'a.txt', at: 5 }]);
  });

  test('nextUserSaves keeps the newest 5000 entries', () => {
    const full = Array.from({ length: USER_SAVES_CAP }, (_, i) => ({ relPath: `f${i}.txt`, at: i }));
    const next = nextUserSaves(full, 'new.txt', 99999);
    expect(next).toHaveLength(USER_SAVES_CAP);
    expect(next[0].relPath).toBe('f1.txt');
    expect(next[next.length - 1]).toEqual({ relPath: 'new.txt', at: 99999 });
  });

  test('readUserSaves: missing, malformed or non-array means none; bad entries are dropped', () => {
    expect(readUserSaves(storage)).toEqual([]);
    mkdirSync(storage, { recursive: true });
    writeFileSync(userSavesPath(storage), '{not json');
    expect(readUserSaves(storage)).toEqual([]);
    writeFileSync(userSavesPath(storage), JSON.stringify({ relPath: 'a.txt', at: 1 }));
    expect(readUserSaves(storage)).toEqual([]);
    writeFileSync(userSavesPath(storage), JSON.stringify([{ relPath: 'a.txt', at: 1 }, { relPath: '', at: 2 }, { at: 3 }, null, { relPath: 'b.txt', at: 'x' }]));
    expect(readUserSaves(storage)).toEqual([{ relPath: 'a.txt', at: 1 }]);
  });

  test('recordUserSave records a save even when no call is running, and appends', () => {
    recordUserSave(storage, 'a.txt', 1);
    recordUserSave(storage, 'sub/b.txt', 2);
    expect(readUserSaves(storage)).toEqual([{ relPath: 'a.txt', at: 1 }, { relPath: 'sub/b.txt', at: 2 }]);
  });

  test('editorSaveSkip on win32 matches case-insensitively, logs the diff path, and is case-sensitive elsewhere', () => {
    const logs: string[] = [];
    const saves = [{ relPath: 'Src/A.txt', at: 10 }];
    const win = editorSaveSkip(saves, 5, (m) => logs.push(m), 'win32');
    expect(win('src/a.txt')).toBe(true);
    expect(logs).toEqual(['skipped (saved in editor): src/a.txt']);
    expect(editorSaveSkip(saves, 5, () => {}, 'linux')('src/a.txt')).toBe(false);
    expect(editorSaveSkip(saves, 5, () => {}, 'linux')('Src/A.txt')).toBe(true);
  });

  test('editorSaveSkip: only saves at or after `since` skip, each path logged once', () => {
    const logs: string[] = [];
    const skip = editorSaveSkip([{ relPath: 'old.txt', at: 1 }, { relPath: 'a.txt', at: 10 }, { relPath: 'a.txt', at: 12 }], 5, (m) => logs.push(m));
    expect(skip('old.txt')).toBe(false);
    expect(skip('b.txt')).toBe(false);
    expect(skip('a.txt')).toBe(true);
    expect(skip('a.txt')).toBe(true);
    expect(logs).toEqual(['skipped (saved in editor): a.txt']);
  });
});

const write = (rel: string, text: string) => {
  mkdirSync(path.dirname(join(proj, rel)), { recursive: true });
  writeFileSync(join(proj, rel), text);
};
const baseline = (rel: string): BaselineRecord | undefined => {
  const p = baselinePath(storage, rel);
  return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : undefined;
};
const call = (event: string, tool: string, id: string) =>
  runHook(['--claude-review', event], JSON.stringify({ tool_name: tool, tool_use_id: id, tool_input: { command: 'x' } }), { ...env, CLAUDE_PROJECT_DIR: proj });
const plain = (event: string) => runHook(['--claude-review', event], '{}', { ...env, CLAUDE_PROJECT_DIR: proj });
const log = () => readFileSync(join(storage, 'hook.log'), 'utf8');

describe('editor saves during a shell call (hook)', () => {
  gitTest('a save inside the window gets no baseline and is logged', async () => {
    write('a.txt', 'v0');
    await plain('UserPromptSubmit');
    await call('PreToolUse', 'Bash', 'A');
    write('a.txt', 'by shell');
    writeFileSync(userSavesPath(storage), JSON.stringify([{ relPath: 'a.txt', at: Date.now() }]));
    await call('PostToolUse', 'Bash', 'A');
    expect(baseline('a.txt')).toBeUndefined();
    expect(log()).toContain('skipped (saved in editor): a.txt');
  });

  gitTest('a save before the window started does not skip: baseline written', async () => {
    write('a.txt', 'v0');
    await plain('UserPromptSubmit');
    await call('PreToolUse', 'Bash', 'A');
    const startedAt = (await readState(storage)).calls!.A.startedAt;
    write('a.txt', 'by shell');
    writeFileSync(userSavesPath(storage), JSON.stringify([{ relPath: 'a.txt', at: startedAt - 1000 }]));
    await call('PostToolUse', 'Bash', 'A');
    expect(baseline('a.txt')!.content).toBe('v0');
    expect(log()).not.toContain('saved in editor');
  });

  gitTest('a save inside the window is skipped at Stop too', async () => {
    write('a.txt', 'v0');
    await plain('UserPromptSubmit');
    await call('PreToolUse', 'Bash', 'BG');
    write('a.txt', 'by shell');
    writeFileSync(userSavesPath(storage), JSON.stringify([{ relPath: 'a.txt', at: Date.now() }]));
    await plain('Stop');
    expect(baseline('a.txt')).toBeUndefined();
    expect(log()).toContain('skipped (saved in editor): a.txt');
  });

  gitTest('malformed user-saves.json: baseline written and the hook does not throw', async () => {
    write('a.txt', 'v0');
    await plain('UserPromptSubmit');
    await call('PreToolUse', 'Bash', 'A');
    write('a.txt', 'by shell');
    writeFileSync(userSavesPath(storage), '{garbage');
    await call('PostToolUse', 'Bash', 'A');
    expect(baseline('a.txt')!.content).toBe('v0');
  });

  gitTest('UserPromptSubmit removes user-saves.json', async () => {
    mkdirSync(storage, { recursive: true });
    writeFileSync(userSavesPath(storage), JSON.stringify([{ relPath: 'a.txt', at: 1 }]));
    await plain('UserPromptSubmit');
    expect(existsSync(userSavesPath(storage))).toBe(false);
  });
});
