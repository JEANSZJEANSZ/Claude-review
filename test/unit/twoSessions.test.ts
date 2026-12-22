import { existsSync, mkdirSync, readFileSync, promises as fsp, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { runHook } from '../../src/hook/hook';
import { withSnapshotLock } from '../../src/hook/shadow';
import { readState, updateState, writeState } from '../../src/hook/state';
import { TURN_DEAD_MS, endAllTurns } from '../../src/hook/turns';
import { recordUserSave } from '../../src/hook/userSaves';
import { mergeHooks } from '../../src/install/settings';
import { settingsFilePath } from '../../src/install/settingsFile';
import { changesPath } from '../../src/shared/changes';
import { baselinePath, statePath, storageDirFor } from '../../src/shared/paths';
import type { BaselineRecord, CallWindow } from '../../src/shared/types';
import { nodeFileIO } from '../../src/store/io';
import { ReviewStore } from '../../src/store/store';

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
/** Claude is about to edit the file (and may have to wait for the user's permission). */
const preEdit = (sid: string, rel: string, dir = proj) => run('PreToolUse', sid, { tool_name: 'Edit', tool_input: { file_path: join(dir, rel) } });
const edit = async (sid: string, rel: string, text: string, dir = proj) => {
  await preEdit(sid, rel, dir);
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
    expect(await copies()).toHaveLength(1); // A's call may have changed the file too, and A still works
    await stop('A');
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
    await stop('A'); // until then its call may have changed the file too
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

/** The sessions noted next to a copy, one per line. */
const noted = (rel: string, dir = proj): string[] => {
  const f = changesPath(baselinePath(sdOf(dir), rel));
  return existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).id) : [];
};

describe('a file that both sessions changed', () => {
  beforeEach(() => put('x.txt', 'x0\n'));
  const first = { content: 'x0\n', sessionId: 'B' };

  test("B's next prompt leaves the copy while A's interrupted change needs it, and keeps it later", async () => {
    await prompt('B');
    await edit('B', 'x.txt', 'x1\n');
    await stop('B');
    await prompt('A');
    await edit('A', 'x.txt', 'x2\n');
    await run('Interrupt', 'A');
    await prompt('B');
    expect(copy('x.txt')).toEqual(first);
    await stop('B');
    await prompt('A'); // A's change is still from an unfinished turn
    await prompt('B');
    expect(copy('x.txt')).toEqual(first);
    await stop('A');
    await stop('B');
    await prompt('B');
    expect(await copies()).toEqual([]);
    expect(noted('x.txt')).toEqual([]);
  });

  test('the same while A still works', async () => {
    await prompt('A');
    await prompt('B');
    await edit('B', 'x.txt', 'x1\n');
    await edit('A', 'x.txt', 'x2\n');
    await stop('B');
    await prompt('B');
    expect(copy('x.txt')).toEqual(first);
    await stop('A');
    await prompt('B'); // both changes are from turns that ended normally
    expect(await copies()).toEqual([]);
  });

  test.each(['PostToolUse', 'Interrupt'])("the same for a shell call of A that ends with %s; a file it did not change is not A's", async (how) => {
    put('y.txt', 'y0\n');
    await prompt('B');
    await edit('B', 'x.txt', 'x1\n');
    await edit('B', 'y.txt', 'y1\n');
    await stop('B');
    await prompt('A');
    await pre('A', 'TA', how === 'Interrupt');
    put('x.txt', 'x2\n');
    if (how === 'Interrupt') await run('Interrupt', 'A');
    else await post('A', 'TA');
    expect(noted('x.txt')).toEqual(['A']);
    expect(noted('y.txt')).toEqual([]);
    await prompt('B');
    expect(copy('x.txt')).toEqual(first);
    expect(copy('y.txt')).toBeUndefined();
  });

  test('a file that only appears in the snapshot, because the call changed .gitignore, is not noted', async () => {
    put('.gitignore', 'dir/\n');
    mkdirSync(join(proj, 'dir'));
    put('dir/f.txt', '0\n');
    await prompt('B');
    await edit('B', 'dir/f.txt', '1\n');
    await new Promise((r) => setTimeout(r, 2_300)); // file times may be coarse: two seconds of slack
    await prompt('A');
    await pre('A', 'TA');
    put('.gitignore', '\n');
    await post('A', 'TA');
    expect(copy('.gitignore')).toEqual({ content: 'dir/\n', sessionId: 'A' });
    expect(noted('dir/f.txt')).toEqual([]);
    await pre('A', 'TB');
    put('dir/f.txt', '2\n');
    await post('A', 'TB');
    expect(noted('dir/f.txt')).toEqual(['A']);
  });

  test('inside overlapping shell calls the session that did not get the copy is noted too', async () => {
    await prompt('A');
    await prompt('B');
    await pre('A', 'TA');
    await tick();
    await pre('B', 'TB');
    put('x.txt', 'x1\n');
    await post('B', 'TB');
    expect(copy('x.txt')).toEqual({ content: 'x0\n', sessionId: 'A' });
    expect(noted('x.txt')).toEqual(['B']);
    await post('A', 'TA');
    await stop('A');
    await prompt('A');
    expect(await copies()).toHaveLength(1); // B still works
  });

  test("B's own later change to a file whose copy had to stay is protected like any other", async () => {
    await prompt('A');
    await prompt('B');
    await edit('B', 'x.txt', 'x1\n');
    await edit('A', 'x.txt', 'x2\n');
    await stop('B');
    await prompt('B');
    await edit('B', 'x.txt', 'x3\n');
    await run('Interrupt', 'B');
    await stop('A');
    await prompt('B');
    expect(copy('x.txt')).toEqual(first);
  });

  test('one note per session and turn, and none for the session that made the copy', async () => {
    await prompt('B');
    await edit('B', 'x.txt', 'x1\n');
    await edit('B', 'x.txt', 'x2\n');
    expect(existsSync(changesPath(baselinePath(sdOf(proj), 'x.txt')))).toBe(false);
    await prompt('A');
    for (const n of [3, 4, 5]) await edit('A', 'x.txt', `x${n}\n`);
    expect(noted('x.txt')).toEqual(['A']);
    await stop('A');
    await prompt('A');
    await edit('A', 'x.txt', 'x6\n'); // a new turn: the old note does not cover this change
    await prompt('B');
    expect(copy('x.txt')).toEqual(first);
  });

  test.each(['acceptFile', 'rejectFile'] as const)('after the user decides (%s) no note is left, and a late one brings nothing back', async (decide) => {
    const store = new ReviewStore({ projectDir: proj, storageDir: sdOf(proj), io: nodeFileIO });
    await prompt('B');
    await edit('B', 'x.txt', 'x1\n');
    await prompt('A');
    await edit('A', 'x.txt', 'x2\n');
    await run('Interrupt', 'A');
    await stop('B');
    const notes = changesPath(baselinePath(sdOf(proj), 'x.txt'));
    const late = readFileSync(notes, 'utf8');
    await store[decide]('x.txt');
    expect(existsSync(notes)).toBe(false);
    writeFileSync(notes, late); // a hook that was writing it at that moment
    await store.refresh();
    expect(store.files).toEqual([]);
    await tick();
    await prompt('B');
    await edit('B', 'x.txt', 'x3\n');
    await stop('B');
    await prompt('B');
    expect(await copies()).toEqual([]); // the note belongs to the old copy: it does not hold the new one
  });

  test('the copy goes while A waits to be noted: A gets a new copy', async () => {
    await prompt('B');
    await edit('B', 'x.txt', 'x1\n');
    await stop('B');
    await prompt('A');
    let a: Promise<void> | undefined;
    await withSnapshotLock(sdOf(proj), async () => {
      a = preEdit('A', 'x.txt');
      await new Promise((r) => setTimeout(r, 1_000));
      rmSync(baselinePath(sdOf(proj), 'x.txt')); // auto-keep of B, under this lock
      return true;
    });
    await a;
    expect(copy('x.txt')).toEqual({ content: 'x1\n', sessionId: 'A' });
  });

  test("in a linked folder: the folder's own session does not keep what A needs, and the other way round", async () => {
    mark(proj, [proj, proj2]);
    mark(proj2, [proj, proj2]);
    for (const f of ['c.txt', 'a.txt']) put(f, '0\n', proj2);
    await prompt('C', proj2);
    await run('PreToolUse', 'C', { tool_name: 'Edit', tool_input: { file_path: join(proj2, 'c.txt') } }, proj2);
    put('c.txt', '1\n', proj2);
    await stop('C', proj2);
    await prompt('A');
    await edit('A', 'c.txt', '2\n', proj2);
    await edit('A', 'a.txt', '2\n', proj2);
    await run('Interrupt', 'A');
    await prompt('C', proj2);
    expect(copy('c.txt', proj2)).toEqual({ content: '0\n', sessionId: 'C' });
    await run('PreToolUse', 'C', { tool_name: 'Edit', tool_input: { file_path: join(proj2, 'a.txt') } }, proj2);
    put('a.txt', '3\n', proj2);
    await run('Interrupt', 'C', {}, proj2);
    await prompt('A');
    await stop('A');
    await prompt('A'); // A may keep a.txt now, but C's interrupted change needs its copy
    expect(copy('a.txt', proj2)).toEqual({ content: '0\n', sessionId: 'A' });
    await prompt('C', proj2);
    await stop('C', proj2);
    await prompt('C', proj2);
    expect(copy('c.txt', proj2)).toBeUndefined();
    await stop('C', proj2);
    await stop('A');
    await prompt('A'); // the folder is looked at again
    expect(copy('a.txt', proj2)).toBeUndefined();
  });
});

describe('an edit that waits for permission longer than 30 minutes', () => {
  beforeEach(() => put('x.txt', 'x0\n'));
  const storeOf = (dir: string) => new ReviewStore({ projectDir: dir, storageDir: sdOf(dir), io: nodeFileIO });

  /** A waits, B ends its turn: A counts as dead and the folder is unlocked. */
  const waitForAnswer = async (dir = proj) => {
    await prompt('A');
    await preEdit('A', 'x.txt', dir);
    await prompt('B');
    await age('A');
    await tick();
    await stop('B');
    const store = storeOf(dir);
    await store.refresh();
    expect(store.running).toBe(false);
    expect(store.files).toEqual([]);
    return store;
  };

  test('its copy survives the end of the turn of another session', async () => {
    const store = await waitForAnswer();
    put('x.txt', 'x1\n'); // the user allows it
    await store.refresh();
    expect(store.files.map((f) => f.relPath)).toEqual(['x.txt']);
  });

  test("the same when the copy is B's", async () => {
    await prompt('B');
    await edit('B', 'x.txt', 'x1\n');
    await stop('B');
    await prompt('A');
    await preEdit('A', 'x.txt');
    put('x.txt', 'x0\n'); // the user took B's change back by hand
    await prompt('B');
    await age('A');
    await tick();
    await stop('B');
    const store = storeOf(proj);
    await store.refresh();
    expect(await copies()).toHaveLength(1);
  });

  test('the same in a linked folder, whose state does not know the session', async () => {
    mark(proj, [proj, proj2]);
    mark(proj2, [proj, proj2]);
    put('x.txt', 'x0\n', proj2);
    const store = await waitForAnswer(proj2);
    put('x.txt', 'x1\n', proj2);
    await store.refresh();
    expect(store.files.map((f) => f.relPath)).toEqual(['x.txt']);
  });

  test.each(['prompt', 'SessionEnd', 'Interrupt'])("the copy of a denied edit goes with the session's next %s", async (what) => {
    const store = await waitForAnswer();
    expect(await copies()).toHaveLength(1);
    if (what === 'prompt') {
      await prompt('A');
      await tick();
      await stop('A');
    } else await run(what, 'A');
    await store.refresh();
    expect(await copies()).toEqual([]);
  });

  test('a session that never comes back: the copy goes after a day', async () => {
    const store = await waitForAnswer();
    const hour = 3_600_000;
    const old = (hours: number) => {
      const f = baselinePath(sdOf(proj), 'x.txt');
      const at = Date.now() - hours * hour;
      writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, 'utf8')), capturedAt: new Date(at).toISOString() }));
      return updateState(sdOf(proj), (st) => void (st.turns!.A.startedAt = at - 1_000));
    };
    await old(23);
    await store.refresh();
    expect(await copies()).toHaveLength(1);
    await old(25);
    await store.refresh();
    expect(await copies()).toEqual([]);
  });

  test('after Unlock the copy stays too', async () => {
    await prompt('A');
    await preEdit('A', 'x.txt');
    await tick();
    await updateState(sdOf(proj), endAllTurns);
    const store = storeOf(proj);
    await store.refresh();
    expect(await copies()).toHaveLength(1);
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
