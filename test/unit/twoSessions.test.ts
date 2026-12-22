import { existsSync, mkdirSync, readFileSync, promises as fsp, writeFileSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { runHook } from '../../src/hook/hook';
import { readState, updateState, writeState } from '../../src/hook/state';
import { TURN_DEAD_MS } from '../../src/hook/turns';
import { recordUserSave } from '../../src/hook/userSaves';
import { mergeHooks } from '../../src/install/settings';
import { settingsFilePath } from '../../src/install/settingsFile';
import { baselinePath, statePath, storageDirFor } from '../../src/shared/paths';
import type { BaselineRecord, CallWindow } from '../../src/shared/types';

// Two Claude sessions, A and B, started in the same folder. Real snapshots: these tests run git.
let proj: string;
let proj2: string;
let home: string;
let env: NodeJS.ProcessEnv;

beforeEach(async () => {
  proj = await fsp.mkdtemp(join(os.tmpdir(), 'cr-two-'));
  proj2 = await fsp.mkdtemp(join(os.tmpdir(), 'cr-two2-'));
  home = await fsp.mkdtemp(join(os.tmpdir(), 'cr-twoh-'));
  env = { ...process.env, CLAUDE_REVIEW_HOME: home };
  mark(proj, [proj]);
  installHooks(true);
});
afterEach(async () => {
  for (const d of [proj, proj2, home]) await fsp.rm(d, { recursive: true, force: true });
});

const sdOf = (dir: string) => storageDirFor(dir, env);
function mark(dir: string, siblings: string[]): void {
  mkdirSync(sdOf(dir), { recursive: true });
  writeFileSync(join(sdOf(dir), 'root.json'), JSON.stringify({ projectDir: dir, owners: { [String(process.pid)]: { siblings } } }));
}
/** With or without the events that report an interrupted turn (Claude Code 2.1.335). */
function installHooks(turnEnd: boolean): void {
  mkdirSync(join(proj, '.claude'), { recursive: true });
  writeFileSync(settingsFilePath(proj), JSON.stringify(mergeHooks({}, '/x/hook.js', { turnEnd })));
}
const run = (event: string, sid: string | undefined, extra: object = {}, dir = proj) =>
  runHook(['--claude-review', event], JSON.stringify({ ...(sid ? { session_id: sid } : {}), ...extra }), { ...env, CLAUDE_PROJECT_DIR: dir });
const prompt = (sid: string, dir = proj) => run('UserPromptSubmit', sid, {}, dir);
const stop = (sid: string, dir = proj) => run('Stop', sid, {}, dir);
const pre = (sid: string, key: string, background = false) => run('PreToolUse', sid, { tool_name: 'Bash', tool_use_id: key, tool_input: { command: 'x', run_in_background: background } });
const post = (sid: string, key: string) => run('PostToolUse', sid, { tool_name: 'Bash', tool_use_id: key });
const edit = async (sid: string, rel: string, text: string, dir = proj) => {
  await run('PreToolUse', sid, { tool_name: 'Edit', tool_input: { file_path: join(dir, rel) } });
  put(rel, text, dir);
};
const put = (rel: string, text: string, dir = proj) => writeFileSync(join(dir, rel), text);
const copy = (rel: string, dir = proj): Pick<BaselineRecord, 'content' | 'sessionId'> | undefined => {
  const f = baselinePath(sdOf(dir), rel);
  if (!existsSync(f)) return undefined;
  const { content, sessionId } = JSON.parse(readFileSync(f, 'utf8')) as BaselineRecord;
  return { content, sessionId };
};
const copies = (dir = proj) => (existsSync(join(sdOf(dir), 'baselines')) ? fsp.readdir(join(sdOf(dir), 'baselines')) : Promise.resolve([]));
const windows = async (dir = proj) => Object.keys((await readState(sdOf(dir))).calls ?? {});
const raw = (dir = proj) => JSON.parse(readFileSync(statePath(sdOf(dir)), 'utf8'));
const tick = () => new Promise((r) => setTimeout(r, 5));
/** Session `sid` and its shell calls show no sign of life for 31 minutes. */
const age = (sid: string, dir = proj) =>
  updateState(sdOf(dir), (st) => {
    const old = Date.now() - TURN_DEAD_MS - 60_000;
    if (st.turns?.[sid]) st.turns[sid].seenAt = old;
    for (const w of Object.values(st.calls ?? {})) if (w.sessionId === sid) w.startedAt = old;
  });

describe('shell calls of two sessions in one folder', () => {
  test("a prompt from B does not lose A's running shell call", async () => {
    put('a.txt', 'a0\n');
    await prompt('A');
    await pre('A', 'TA');
    await prompt('B');
    expect(await windows()).toEqual(['TA']);
    put('a.txt', 'a1\n');
    await post('A', 'TA');
    expect(copy('a.txt')).toEqual({ content: 'a0\n', sessionId: 'A' });
    expect(await windows()).toEqual([]);
  });

  test.each([true, false])("B's Stop does not close, record or drop A's window (Esc is reported: %s)", async (reported) => {
    installHooks(reported);
    put('a.txt', 'a0\n');
    await prompt('A');
    await pre('A', 'TA');
    put('a.txt', 'a1\n');
    await prompt('B');
    await stop('B');
    expect((await readState(sdOf(proj))).running).toBe(reported); // older Claude Code: the folder unlocks, as in 0.6.0
    expect(await windows()).toEqual(['TA']);
    expect(await copies()).toEqual([]);
    await prompt('B');
    expect(await windows()).toEqual(['TA']);
    await post('A', 'TA');
    expect(copy('a.txt')).toEqual({ content: 'a0\n', sessionId: 'A' });
    expect(await windows()).toEqual([]);
  });

  test("B's Stop closes B's own open window and leaves A's younger one", async () => {
    put('b.txt', 'b0\n');
    await prompt('A');
    await prompt('B');
    await pre('B', 'TB', true);
    await pre('A', 'TA');
    put('b.txt', 'b1\n');
    await stop('B');
    expect(copy('b.txt')).toEqual({ content: 'b0\n', sessionId: 'B' });
    expect(await windows()).toEqual(['TA']);
  });

  test.each(['PostToolUse', 'Stop'])('a change inside the calls of both: one copy, from before both calls, for the call that began first (B ends with %s)', async (how) => {
    put('x.txt', 'x0\n');
    put('y.txt', 'y0\n');
    await prompt('A');
    await prompt('B');
    await pre('A', 'TA');
    put('x.txt', 'x1\n'); // only A's call can have done this
    await tick();
    await pre('B', 'TB', how === 'Stop');
    put('x.txt', 'x2\n');
    put('y.txt', 'y1\n');
    if (how === 'Stop') await stop('B');
    else await post('B', 'TB');
    expect(copy('x.txt')).toEqual({ content: 'x0\n', sessionId: 'A' });
    expect(copy('y.txt')).toEqual({ content: 'y0\n', sessionId: 'A' });
    expect(await windows()).toEqual(['TA']);
    await post('A', 'TA');
    expect(await copies()).toHaveLength(2);
    expect(copy('x.txt')).toEqual({ content: 'x0\n', sessionId: 'A' });
  });

  test('the call that began first ends first: it gets the changes of both so far, the other one the rest', async () => {
    put('x.txt', 'x0\n');
    put('y.txt', 'y0\n');
    await prompt('A');
    await prompt('B');
    await pre('A', 'TA');
    await tick();
    await pre('B', 'TB');
    put('x.txt', 'x1\n');
    await post('A', 'TA');
    put('x.txt', 'x2\n');
    put('y.txt', 'y1\n');
    await post('B', 'TB');
    expect(copy('x.txt')).toEqual({ content: 'x0\n', sessionId: 'A' });
    expect(copy('y.txt')).toEqual({ content: 'y0\n', sessionId: 'B' });
  });

  test("while A's call runs, B's prompt leaves B's newer changes pending; they would come back as A's", async () => {
    for (const f of ['old.txt', 'new.txt']) put(f, '0\n');
    await prompt('B');
    await edit('B', 'old.txt', '1\n');
    await tick();
    await prompt('A');
    await pre('A', 'TA');
    await tick();
    await edit('B', 'new.txt', '1\n');
    await stop('B');
    await prompt('B');
    expect(copy('old.txt')).toBeUndefined(); // before A's call: kept as always
    expect(copy('new.txt')).toEqual({ content: '0\n', sessionId: 'B' });
    await post('A', 'TA');
    expect(await copies()).toHaveLength(1);
    await stop('B');
    await prompt('B');
    expect(await copies()).toEqual([]);
  });

  test("a file the user saved during A's call stays the user's when B sends a prompt", async () => {
    put('u.txt', 'u0\n');
    await prompt('A');
    await pre('A', 'TA');
    put('u.txt', 'user\n');
    recordUserSave(sdOf(proj), 'u.txt', Date.now());
    await prompt('B');
    await post('A', 'TA');
    expect(copy('u.txt')).toBeUndefined();
  });

  test.each(['prompt', 'Stop'])("30 minutes without a sign of life: the %s of B drops A's window, and its changes are not B's", async (what) => {
    put('a.txt', 'a0\n');
    await prompt('A');
    await prompt('B');
    await pre('A', 'TA');
    put('a.txt', 'a1\n');
    await age('A');
    await (what === 'Stop' ? stop('B') : prompt('B'));
    expect(await windows()).toEqual([]);
    expect(await copies()).toEqual([]);
  });

  test("the end of session A drops A's window only", async () => {
    await prompt('A');
    await prompt('B');
    await pre('A', 'TA');
    await pre('B', 'TB');
    await run('SessionEnd', 'A');
    expect(await windows()).toEqual(['TB']);
    expect((await readState(sdOf(proj))).running).toBe(true);
  });

  test('windows without an id (0.6.0) follow the old rule: any prompt drops them, any Stop closes them', async () => {
    put('a.txt', 'a0\n');
    await prompt('A');
    await pre('A', 'T');
    const old = () =>
      writeFileSync(statePath(sdOf(proj)), JSON.stringify({ running: true, updatedAt: 'x', turnStartedAt: Date.now(), calls: { T: win } }));
    const { sessionId: _, ...win } = raw().calls.T as CallWindow;
    put('a.txt', 'a1\n');
    old();
    await prompt('B');
    expect(await windows()).toEqual([]);
    expect(await copies()).toEqual([]);
    old();
    await stop('B');
    expect(await windows()).toEqual([]);
    expect(copy('a.txt')).toEqual({ content: 'a0\n', sessionId: 'B' });
  });
});

describe('linked folders of two sessions', () => {
  beforeEach(() => {
    mark(proj, [proj, proj2]);
    mark(proj2, [proj, proj2]);
    put('l.txt', 'l0\n', proj2);
  });
  const other = () => readState(sdOf(proj2));

  test('a linked folder used by A and B stays locked until both have stopped', async () => {
    await prompt('A');
    await prompt('B');
    await edit('A', 'l.txt', 'l1\n', proj2);
    await pre('B', 'TB');
    await pre('A', 'TA');
    expect(await windows(proj2)).toEqual(['TB', 'TA']);
    await post('B', 'TB');
    await stop('B');
    expect(await other()).toMatchObject({ running: true, lockedBy: sdOf(proj) });
    expect(await windows(proj2)).toEqual(['TA']);
    expect(raw().linked).toEqual([sdOf(proj2)]); // 0.6.0 unlocks by this list
    await prompt('B');
    expect((await other()).running).toBe(true);
    expect(await windows(proj2)).toEqual(['TA']);
    put('m.txt', 'new\n', proj2);
    await post('A', 'TA');
    expect(copy('m.txt', proj2)).toMatchObject({ sessionId: 'A' });
    await stop('A');
    expect(await other()).toMatchObject({ running: false });
    expect((await other()).lockedBy).toBeUndefined();
    expect(raw().linked).toBeUndefined();
    await stop('B');
    expect((await readState(sdOf(proj))).running).toBe(false);
  });

  test("a prompt in the linked folder itself does not lose A's call there, and A's Stop leaves that session's lock", async () => {
    await prompt('A');
    await pre('A', 'TA');
    await prompt('C', proj2);
    expect(await windows(proj2)).toEqual(['TA']);
    put('l.txt', 'l1\n', proj2);
    await post('A', 'TA');
    expect(copy('l.txt', proj2)).toEqual({ content: 'l0\n', sessionId: 'A' });
    expect(await windows(proj2)).toEqual([]);
    await pre('A', 'TA2'); // proj2 is busy with C: not windowed there
    expect(await windows(proj2)).toEqual([]);
    await stop('A');
    expect(await other()).toMatchObject({ running: true, turns: { C: { open: true } } });
  });

  test("A's background call in a folder that another session took over is closed at A's Stop", async () => {
    await prompt('A');
    await pre('A', 'TA', true);
    await prompt('C', proj2);
    put('l.txt', 'l1\n', proj2);
    await stop('A');
    expect(copy('l.txt', proj2)).toEqual({ content: 'l0\n', sessionId: 'A' });
    expect(await windows(proj2)).toEqual([]);
    expect((await other()).running).toBe(true);
  });

  test("a folder linked by a session that crashed is unlocked by B's Stop", async () => {
    await prompt('A');
    await edit('A', 'l.txt', 'l1\n', proj2);
    await prompt('B');
    await stop('B');
    expect((await other()).running).toBe(true);
    await prompt('B');
    await age('A');
    await stop('B');
    expect((await other()).running).toBe(false);
    expect(copy('l.txt', proj2)).toEqual({ content: 'l0\n', sessionId: 'A' });
  });

  test("B's changes in a linked folder where A's call still runs wait too, and are kept by a later prompt", async () => {
    await prompt('A');
    await prompt('B');
    await pre('A', 'TA');
    await tick();
    await edit('B', 'l.txt', 'l1\n', proj2);
    await stop('B');
    await prompt('B');
    expect(copy('l.txt', proj2)).toEqual({ content: 'l0\n', sessionId: 'B' });
    await post('A', 'TA');
    await stop('B');
    await prompt('B');
    expect(await copies(proj2)).toEqual([]);
  });

  test('the end of session A unlocks a folder that only A linked', async () => {
    await prompt('A');
    await prompt('B');
    await edit('A', 'l.txt', 'l1\n', proj2);
    await run('SessionEnd', 'A');
    expect((await other()).running).toBe(false);
    expect((await readState(sdOf(proj))).running).toBe(true);
  });

  test('links of a 0.6.0 state are unlocked by the next Stop of any session', async () => {
    await writeState(sdOf(proj2), { running: true, lockedBy: sdOf(proj) });
    writeFileSync(statePath(sdOf(proj)), JSON.stringify({ running: true, updatedAt: 'x', turnStartedAt: 5, linked: [sdOf(proj2)] }));
    await stop('B');
    expect((await other()).running).toBe(false);
    expect(raw()).toMatchObject({ running: false, prevTurn: { linked: [sdOf(proj2)], startedAt: 5 } });
    expect(raw().linked).toBeUndefined();
  });
});

test('one session only: the state file and results are the same as before', async () => {
  put('a.txt', 'a0\n');
  const id = 'A';
  await prompt(id);
  await pre(id, 'T1');
  const during = raw();
  expect(Object.keys(during).sort()).toEqual(['calls', 'running', 'turnStartedAt', 'turns', 'updatedAt']);
  expect(Object.keys(during.calls.T1).sort()).toEqual(['background', 'nested', 'repos', 'scan', 'sessionId', 'startedAt', 'tree']);
  put('a.txt', 'a1\n');
  await post(id, 'T1');
  expect(copy('a.txt')).toEqual({ content: 'a0\n', sessionId: id });
  await stop(id);
  const after = raw();
  expect(Object.keys(after).sort()).toEqual(['running', 'turnStartedAt', 'turns', 'updatedAt']);
  expect(after).toMatchObject({ running: false, turnStartedAt: during.turnStartedAt });
  expect(Object.keys(after.turns.A).sort()).toEqual(['open', 'seenAt', 'startedAt']);
  await prompt(id);
  expect(await copies()).toEqual([]);
  expect(Object.keys(raw()).sort()).toEqual(['running', 'turnStartedAt', 'turns', 'updatedAt']);
});
