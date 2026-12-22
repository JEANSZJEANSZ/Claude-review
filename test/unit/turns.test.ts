import { existsSync, mkdirSync, readFileSync, promises as fsp, writeFileSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { runHook } from '../../src/hook/hook';
import { diffSinceSnapshot, withSnapshotLock } from '../../src/hook/shadow';
import { readState, updateState, writeState } from '../../src/hook/state';
import { TURN_DEAD_MS, dropDeadTurns, endAllTurns, endTurn, openTurn, pendingSince, releaseLock, touchTurn, turnStart } from '../../src/hook/turns';
import { mergeHooks } from '../../src/install/settings';
import { settingsFilePath } from '../../src/install/settingsFile';
import { baselinePath, statePath, storageDirFor } from '../../src/shared/paths';
import type { CallWindow, ReviewState, TurnEntry } from '../../src/shared/types';

vi.mock('../../src/hook/shadow', async (original) => {
  const real = await original<typeof import('../../src/hook/shadow')>();
  return { ...real, diffSinceSnapshot: vi.fn(async () => ({ created: 0, complete: true })) };
});
const diff = vi.mocked(diffSinceSnapshot);

const idle: ReviewState = { running: false, updatedAt: '' };
const turn = (t: Partial<TurnEntry> = {}): TurnEntry => ({ startedAt: 100, seenAt: 100, open: true, ...t });
const win = (startedAt: number): CallWindow => ({ nested: {}, repos: [], scan: { truncated: false, at: startedAt }, startedAt, background: false });

describe('turns: pure functions', () => {
  test('openTurn: the first prompt opens a turn with nothing unfinished', () => {
    const st = openTurn(idle, 'A', 1_000);
    expect(st).toMatchObject({ running: true, turnStartedAt: 1_000, turns: { A: { startedAt: 1_000, seenAt: 1_000, open: true } } });
    expect(st.turns!.A.unfinishedSince).toBeUndefined();
    expect(st.unfinishedSince).toBeUndefined();
  });
  test('openTurn over an open turn (Esc without an Interrupt hook) remembers the oldest start', () => {
    const second = openTurn(openTurn(idle, 'A', 1_000), 'A', 2_000);
    expect(second.turns!.A).toEqual({ startedAt: 2_000, seenAt: 2_000, open: true, unfinishedSince: 1_000 });
    expect(openTurn(second, 'A', 3_000).turns!.A.unfinishedSince).toBe(1_000);
    expect(second.unfinishedSince).toBe(1_000); // the summary older versions read
  });
  test('openTurn does not mutate its input and leaves other sessions alone', () => {
    const before: ReviewState = { running: true, updatedAt: '', turns: { B: turn() } };
    const copy = JSON.parse(JSON.stringify(before));
    const after = openTurn(before, 'A', 5_000);
    expect(before).toEqual(copy);
    expect(after.turns!.B).toEqual(turn());
  });
  test('openTurn on a 0.6.0 state still running: the unknown turn counts as unfinished', () => {
    expect(openTurn({ running: true, updatedAt: '', turnStartedAt: 700 }, 'A', 5_000).turns!.A.unfinishedSince).toBe(700);
    expect(openTurn({ running: true, updatedAt: '', turnStartedAt: 700, unfinishedSince: 300 }, 'A', 5_000).turns!.A.unfinishedSince).toBe(300);
    expect(openTurn({ running: true, updatedAt: '' }, 'A', 5_000).turns!.A.unfinishedSince).toBe(0);
    expect(openTurn({ running: false, updatedAt: '', turnStartedAt: 700 }, 'A', 5_000).turns!.A.unfinishedSince).toBeUndefined();
  });
  test('openTurn drops finished entries after a day and keeps unfinished ones', () => {
    const now = 100 * 86_400_000;
    const old = now - 2 * 86_400_000;
    const st = openTurn({ running: false, updatedAt: '', turns: { done: turn({ open: false, seenAt: old }), esc: turn({ open: false, seenAt: old, unfinishedSince: 100 }), recent: turn({ open: false, seenAt: now - 1_000 }) } }, 'A', now);
    expect(Object.keys(st.turns!).sort()).toEqual(['A', 'esc', 'recent']);
  });

  test("endTurn 'finished' closes the turn, drops unfinishedSince and unlocks", () => {
    const st = endTurn({ running: true, updatedAt: '', unfinishedSince: 50, calls: { T: win(1) }, turns: { A: turn({ unfinishedSince: 50 }) } }, 'A', 100, 'finished', 200);
    expect(st).toEqual({ running: false, updatedAt: '', turns: { A: { startedAt: 100, seenAt: 200, open: false } } });
  });
  test("endTurn 'interrupted' keeps the oldest unfinished start", () => {
    const first = endTurn({ running: true, updatedAt: '', turns: { A: turn() } }, 'A', 100, 'interrupted', 200);
    expect(first).toEqual({ running: false, updatedAt: '', turns: { A: { startedAt: 100, seenAt: 200, open: false, unfinishedSince: 100 } } });
    expect(endTurn({ running: true, updatedAt: '', turns: { A: turn({ unfinishedSince: 40 }) } }, 'A', 100, 'interrupted', 200).turns!.A.unfinishedSince).toBe(40);
  });
  test("endTurn 'interrupted' also marks a turn in a folder that is no longer running", () => {
    const st = endTurn({ running: false, updatedAt: '', turns: { A: turn({ open: false }) } }, 'A', 100, 'interrupted', 200);
    expect(st.running).toBe(false);
    expect(st.turns!.A.unfinishedSince).toBe(100);
  });
  test('endTurn changes nothing when a newer turn has begun', () => {
    const st: ReviewState = { running: true, updatedAt: '', turns: { A: turn({ startedAt: 900 }) } };
    expect(endTurn(st, 'A', 100, 'interrupted', 1_000)).toEqual(st);
    expect(endTurn(st, 'A', 0, 'finished', 1_000)).toEqual(st); // 0: there was no entry when the hook started
    expect(endTurn(idle, 'A', 100, 'interrupted', 1_000)).toEqual(idle); // the entry it read is gone
  });
  test('endTurn: another open turn, or another session lock, keeps the folder running with its windows', () => {
    const two = endTurn({ running: true, updatedAt: '', calls: { T: win(1) }, turns: { A: turn(), B: turn() } }, 'B', 100, 'finished', 200);
    expect(two.running).toBe(true);
    expect(Object.keys(two.calls!)).toEqual(['T']);
    const locked = endTurn({ running: true, updatedAt: '', lockedBy: '/other', turns: { A: turn() } }, 'A', 100, 'finished', 200);
    expect(locked).toMatchObject({ running: true, lockedBy: '/other' });
  });
  test('endTurn without an entry (turn began under 0.6.0): finished only unlocks, interrupted protects the unknown turn', () => {
    const old: ReviewState = { running: true, updatedAt: '', turnStartedAt: 700, unfinishedSince: 300 };
    expect(endTurn(old, 'A', 0, 'finished', 900)).toEqual({ running: false, updatedAt: '', turnStartedAt: 700 });
    const esc = endTurn(old, 'A', 0, 'interrupted', 900);
    expect(esc.running).toBe(false);
    expect(esc.turns!.A).toEqual({ startedAt: 0, seenAt: 900, open: false, unfinishedSince: 300 });
    expect(endTurn(idle, 'A', 0, 'interrupted', 900).turns!.A.unfinishedSince).toBe(0); // start unknown: protect everything
  });

  test('touchTurn writes at most once a minute and never reopens a turn that a hook ended', () => {
    const st: ReviewState = { running: true, updatedAt: '', turns: { A: turn() } };
    expect(touchTurn(st, 'A', 100 + 59_999)).toBe(false);
    expect((touchTurn(st, 'A', 100 + 60_000) as ReviewState).turns!.A.seenAt).toBe(60_100);
    expect((touchTurn(st, 'A', 50) as ReviewState).turns!.A.seenAt).toBe(50); // the clock was set back
    expect(touchTurn(st, 'B', 100 + 60_000)).toBe(false);
    // Esc 40 minutes after the last tool call; then the interrupted call's late PostToolUseFailure and a background agent
    let esc = endTurn(st, 'A', 100, 'interrupted', 100 + 40 * 60_000);
    expect(touchTurn(esc, 'A', 101 + 40 * 60_000)).toBe(false);
    for (const min of [60, 80, 100]) {
      esc = touchTurn(esc, 'A', min * 60_000) as ReviewState;
      expect(esc).toMatchObject({ running: false, turns: { A: { open: false, seenAt: min * 60_000, unfinishedSince: 100 } } });
    }
    const done = endTurn(st, 'A', 100, 'finished', 200);
    expect(touchTurn(done, 'A', 200 + 2 * TURN_DEAD_MS)).toBe(false);
  });
  test('touchTurn reopens a turn that was only taken for dead (one very long call)', () => {
    const dead = dropDeadTurns({ running: true, updatedAt: '', turns: { A: turn() } }, 100 + TURN_DEAD_MS);
    expect(dead.running).toBe(false);
    const back = touchTurn(dead, 'A', 200 + TURN_DEAD_MS) as ReviewState;
    expect(back).toMatchObject({ running: true, turns: { A: { open: true, startedAt: 100, unfinishedSince: 100 } } });
  });

  test('`unreported` marks a turn that its own hook did not end; that hook, a sign of life or a new prompt takes it away', () => {
    const dead = dropDeadTurns({ running: true, updatedAt: '', turns: { A: turn() } }, 100 + TURN_DEAD_MS);
    expect(dead.turns!.A.unreported).toBe(true);
    for (const how of ['finished', 'interrupted'] as const) expect(endTurn(dead, 'A', 100, how).turns!.A).not.toHaveProperty('unreported');
    expect((touchTurn(dead, 'A', 200 + TURN_DEAD_MS) as ReviewState).turns!.A).not.toHaveProperty('unreported');
    expect(openTurn(dead, 'A', 9e6).turns!.A).not.toHaveProperty('unreported');
    expect(endTurn({ running: true, updatedAt: '', turns: { A: turn() } }, 'A', 100, 'interrupted').turns!.A).not.toHaveProperty('unreported');
  });

  test('dropDeadTurns: open and unseen for 30 minutes becomes interrupted; `except` and live turns stay', () => {
    const st: ReviewState = { running: true, updatedAt: '', turns: { A: turn(), B: turn({ seenAt: 200 }) } };
    expect(dropDeadTurns(st, 99 + TURN_DEAD_MS)).toEqual(st);
    const one = dropDeadTurns(st, 100 + TURN_DEAD_MS);
    expect(one.running).toBe(true);
    expect(one.turns).toEqual({ A: turn({ open: false, unreported: true, unfinishedSince: 100 }), B: turn({ seenAt: 200 }) });
    expect(dropDeadTurns(st, 100 + TURN_DEAD_MS, 'A')).toEqual(st);
    expect(dropDeadTurns({ running: true, updatedAt: '', turnStartedAt: 5 }, 9e12).running).toBe(true); // no entries: nothing to judge
  });
  test('a `seenAt` far in the future (the clock was set back) counts as unseen; a small clock correction does not', () => {
    const now = 10 * TURN_DEAD_MS;
    const at = (seenAt: number): ReviewState => ({ running: true, updatedAt: '', turns: { A: turn({ seenAt }) } });
    expect(dropDeadTurns(at(now + 30_000), now).running).toBe(true);
    const dead = dropDeadTurns(at(now + 2 * 3_600_000), now);
    expect(dead).toMatchObject({ running: false, turns: { A: { open: false, unfinishedSince: 100 } } });
    expect(touchTurn(dead, 'A', now)).toMatchObject({ running: true, turns: { A: { open: true, seenAt: now } } }); // it was alive after all
  });
  test('endAllTurns: every open turn becomes interrupted, locks and windows go, links stay for the next prompt', () => {
    const st = endAllTurns({ running: true, updatedAt: '', turnStartedAt: 100, unfinishedSince: 40, lockedBy: '/s', linked: ['/x'], calls: { T: win(1) }, turns: { A: turn({ unfinishedSince: 40 }), B: turn({ open: false }) } });
    expect(st).toEqual({ running: false, updatedAt: '', turnStartedAt: 100, linked: ['/x'], turns: { A: turn({ open: false, unreported: true, unfinishedSince: 40 }), B: turn({ open: false }) } });
  });
  test('releaseLock drops the other session lock; an own open turn keeps the folder running', () => {
    expect(releaseLock({ running: true, updatedAt: '', lockedBy: '/s', calls: { T: win(1) }, turns: { A: turn({ open: false, unfinishedSince: 7 }) } })).toEqual({ running: false, updatedAt: '', turns: { A: turn({ open: false, unfinishedSince: 7 }) } });
    expect(releaseLock({ running: true, updatedAt: '', lockedBy: '/s', turns: { A: turn() } }).running).toBe(true);
  });
  test('pendingSince: by entry when there is one, else the 0.6.0 rule', () => {
    const turns = { open: turn(), again: turn({ unfinishedSince: 40 }), esc: turn({ open: false, unfinishedSince: 60 }), done: turn({ open: false }) };
    const st: ReviewState = { running: true, updatedAt: '', turnStartedAt: 500, turns };
    expect(['open', 'again', 'esc', 'done', 'new'].map((s) => pendingSince(st, s))).toEqual([100, 40, 60, undefined, 500]);
    expect(pendingSince(st)).toBe(500);
    expect(pendingSince({ ...st, unfinishedSince: 30 })).toBe(30);
    expect(pendingSince({ ...st, running: false })).toBeUndefined();
    expect(pendingSince({ running: true, updatedAt: '' })).toBe(0);
    expect(turnStart(st, 'open')).toBe(100);
    expect(turnStart(st, 'new')).toBe(0);
  });
});

describe('turns in the hook', { timeout: 30_000 }, () => {
  let proj: string;
  let proj2: string;
  let home: string;
  let env: NodeJS.ProcessEnv;
  beforeEach(async () => {
    proj = await fsp.mkdtemp(join(os.tmpdir(), 'cr-tn-'));
    proj2 = await fsp.mkdtemp(join(os.tmpdir(), 'cr-tn2-'));
    home = await fsp.mkdtemp(join(os.tmpdir(), 'cr-tnh-'));
    env = { ...process.env, CLAUDE_REVIEW_HOME: home, CLAUDE_PROJECT_DIR: proj };
    diff.mockReset();
    diff.mockResolvedValue({ created: 0, complete: true });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const d of [proj, proj2, home]) await fsp.rm(d, { recursive: true, force: true });
  });
  const sdOf = (dir: string) => storageDirFor(dir, env);
  const mark = (dir: string, siblings: string[]) => {
    const sd = sdOf(dir);
    mkdirSync(sd, { recursive: true });
    writeFileSync(join(sd, 'root.json'), JSON.stringify({ projectDir: dir, owners: { [String(process.pid)]: { siblings } } }));
    writeFileSync(join(sd, 'config.json'), JSON.stringify({ trackBash: false }));
  };
  const run = (event: string, sid: string | undefined, extra: object = {}, launchedAt?: number) =>
    runHook(['--claude-review', event], JSON.stringify({ ...(sid ? { session_id: sid } : {}), ...extra }), env, launchedAt);
  const editIn = (dir: string, rel: string, sid: string) => run('PreToolUse', sid, { tool_name: 'Edit', tool_input: { file_path: join(dir, rel) } });
  const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
  const until = async (ok: () => boolean | Promise<boolean>) => {
    for (const end = Date.now() + 20_000; !(await ok()); await tick(20)) if (Date.now() > end) throw new Error('until: timed out');
  };
  /** The next diff waits until the returned function is called. */
  const holdDiff = () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    diff.mockImplementationOnce(async () => {
      await gate;
      return { created: 0, complete: true };
    });
    return release;
  };
  const openWindow = (dir: string, key: string) =>
    updateState(sdOf(dir), (st) => {
      st.calls = { ...(st.calls ?? {}), [key]: win(Date.now()) };
    });
  /** The project's settings as the installer writes them, with or without the events that report an interrupted turn. */
  const installHooks = (dir: string, turnEnd: boolean) => {
    mkdirSync(join(dir, '.claude'), { recursive: true });
    writeFileSync(settingsFilePath(dir), JSON.stringify(mergeHooks({}, '/x/hook.js', { turnEnd })));
  };
  const hookLog = (dir: string) => (existsSync(join(sdOf(dir), 'hook.log')) ? readFileSync(join(sdOf(dir), 'hook.log'), 'utf8') : '');

  test.each(['Interrupt', 'StopFailure', 'Stop'])('a new prompt before the %s hook finishes keeps the new turn locked, with its windows', async (event) => {
    mark(proj, [proj]);
    const sd = sdOf(proj);
    await run('UserPromptSubmit', 'A');
    const t1 = turnStart(await readState(sd), 'A');
    await openWindow(proj, 'T1');
    const release = holdDiff();
    const closing = run(event, 'A');
    await until(() => diff.mock.calls.length === 1);
    await run('UserPromptSubmit', 'A'); // the lock stays busy: this resets without it
    const t2 = turnStart(await readState(sd), 'A');
    expect(t2).toBeGreaterThan(t1);
    await openWindow(proj, 'T2');
    release();
    await closing;
    const st = await readState(sd);
    expect(st.running).toBe(true);
    expect(st.turns!.A).toMatchObject({ startedAt: t2, open: true, unfinishedSince: t1 });
    expect(Object.keys(st.calls ?? {})).toEqual(['T2']);
  }, 60_000);

  test('an Interrupt hook that starts reading only after the next prompt was recorded leaves the new turn alone', async () => {
    mark(proj, [proj]);
    await run('UserPromptSubmit', 'A');
    const launched = Date.now();
    await tick();
    await run('UserPromptSubmit', 'A');
    await openWindow(proj, 'T2');
    await run('Interrupt', 'A', {}, launched);
    const st = await readState(sdOf(proj));
    expect(st.running).toBe(true);
    expect(st.turns!.A.open).toBe(true);
    expect(Object.keys(st.calls ?? {})).toEqual(['T2']);
    expect(diff).not.toHaveBeenCalled();
  });

  test('a prompt that had to reset without the lock opens its turn again when a closing hook overwrote it', async () => {
    mark(proj, [proj]);
    const sd = sdOf(proj);
    await run('UserPromptSubmit', 'A');
    const t1 = turnStart(await readState(sd), 'A');
    let prompt: Promise<void> | undefined;
    await withSnapshotLock(sd, async () => {
      const before = readFileSync(statePath(sd), 'utf8'); // the closing hook read the state here
      prompt = run('UserPromptSubmit', 'A');
      await until(async () => turnStart(await readState(sd), 'A') !== t1);
      const old = JSON.parse(before) as ReviewState;
      await writeState(sd, { ...endTurn(old, 'A', t1, 'interrupted') }); // and wrote it back here
      return true;
    });
    await prompt;
    const st = await readState(sd);
    expect(st.running).toBe(true);
    expect(st.turns!.A).toMatchObject({ open: true, unfinishedSince: t1 });
  }, 60_000);

  test.each(['Interrupt', 'StopFailure', 'Stop'])('linked folder: a late %s does not unlock a folder that the new turn locked again', async (event) => {
    mark(proj, [proj, proj2]);
    mark(proj2, [proj, proj2]);
    writeFileSync(join(proj2, 'b.ts'), 'b0\n');
    const sd = sdOf(proj);
    const other = sdOf(proj2);
    await run('UserPromptSubmit', 'A');
    await editIn(proj2, 'b.ts', 'A');
    await openWindow(proj2, 'T1');
    const release = holdDiff();
    const closing = run(event, 'A');
    await until(() => diff.mock.calls.length === 1); // the session folder is closed, the linked one is being diffed
    expect((await readState(sd)).running).toBe(false);
    await run('UserPromptSubmit', 'A');
    expect((await readState(other)).running).toBe(false);
    // The new turn's edit cannot take the busy lock; write what it would have written.
    await updateState(other, (st) => ({ ...st, running: true, lockedBy: sd, calls: { T2: win(Date.now()) } }));
    release();
    await closing;
    expect(await readState(other)).toMatchObject({ running: true, lockedBy: sd });
    expect(Object.keys((await readState(other)).calls ?? {})).toEqual(['T2']);
    const st = await readState(sd);
    expect(st.running).toBe(true);
    expect(st.turns!.A.open).toBe(true);
    expect(st.carry?.linked).toEqual([other]); // the new prompt's record of the leftover folder is not overwritten
  }, 60_000);

  test('Interrupt in a session with a linked folder: both unlock; the links are carried, not auto-kept next time', async () => {
    mark(proj, [proj, proj2]);
    mark(proj2, [proj, proj2]);
    writeFileSync(join(proj2, 'b.ts'), 'b0\n');
    await run('UserPromptSubmit', 'A');
    await editIn(proj2, 'b.ts', 'A');
    await run('Interrupt', 'A');
    const st = await readState(sdOf(proj));
    expect(st).toMatchObject({ running: false, carry: { linked: [sdOf(proj2)] } });
    expect(st.linked).toBeUndefined();
    expect(st.prevTurn).toBeUndefined();
    expect((await readState(sdOf(proj2))).running).toBe(false);
    expect(hookLog(proj)).not.toContain('lock busy'); // the links are cleared once, under the lock
    await run('UserPromptSubmit', 'A');
    expect((await readState(sdOf(proj))).carry?.linked).toEqual([sdOf(proj2)]);
    await run('Stop', 'A');
    expect((await readState(sdOf(proj))).prevTurn?.linked).toEqual([sdOf(proj2)]);
  });

  test("unlocking a linked folder keeps that folder's own turn entries", async () => {
    mark(proj, [proj]);
    const sd = sdOf(proj);
    const other = sdOf(proj2);
    const own = turn({ open: false, unfinishedSince: 42 });
    await writeState(sd, { running: true, turnStartedAt: 100, linked: [other], turns: { A: turn() } });
    await writeState(other, { running: true, lockedBy: sd, turnStartedAt: 100, turns: { X: own } });
    await run('UserPromptSubmit', 'A'); // leftover link: only unlocked
    expect(await readState(other)).toMatchObject({ running: false, turns: { X: own } });
    await updateState(other, (st) => ({ ...st, running: true, lockedBy: sd }));
    await updateState(sd, (st) => ({ ...st, linked: [other] }));
    await run('Stop', 'A');
    expect(await readState(other)).toMatchObject({ running: false, turns: { X: own } });
  });

  test('SessionEnd ends only its own turn', async () => {
    mark(proj, [proj]);
    const sd = sdOf(proj);
    await run('UserPromptSubmit', 'A');
    await tick();
    await run('UserPromptSubmit', 'B');
    await openWindow(proj, 'T');
    await run('SessionEnd', 'A', { reason: 'other' });
    let st = await readState(sd);
    expect(st.running).toBe(true);
    expect(st.turns!.B.open).toBe(true);
    expect(st.turns!.A).toMatchObject({ open: false, unfinishedSince: st.turns!.A.startedAt });
    await run('SessionEnd', 'B', { reason: 'other' });
    st = await readState(sd);
    expect(st.running).toBe(false);
    expect(diff).not.toHaveBeenCalled(); // state only
  });
  test('SessionEnd after a normal Stop writes nothing; without state it creates nothing', async () => {
    await run('SessionEnd', 'A');
    expect(existsSync(sdOf(proj))).toBe(false);
    mark(proj, [proj]);
    await run('UserPromptSubmit', 'A');
    await run('Stop', 'A');
    const before = readFileSync(statePath(sdOf(proj)), 'utf8');
    await run('SessionEnd', 'A', { reason: 'clear' });
    expect(readFileSync(statePath(sdOf(proj)), 'utf8')).toBe(before);
  });
  test('SessionEnd in the middle of a turn also unlocks the folders that turn linked', async () => {
    mark(proj, [proj, proj2]);
    mark(proj2, [proj, proj2]);
    writeFileSync(join(proj2, 'b.ts'), 'b0\n');
    await run('UserPromptSubmit', 'A');
    await editIn(proj2, 'b.ts', 'A');
    await run('SessionEnd', 'A', { reason: 'prompt_input_exit' });
    expect((await readState(sdOf(proj))).running).toBe(false);
    expect((await readState(sdOf(proj2))).running).toBe(false);
    expect(hookLog(proj)).not.toContain('lock busy');
  });

  test('Stop of session B leaves session A locked; after the Stop of A the folder is unlocked', async () => {
    mark(proj, [proj]);
    installHooks(proj, true);
    const sd = sdOf(proj);
    await run('UserPromptSubmit', 'A');
    await tick();
    await run('UserPromptSubmit', 'B');
    await run('Stop', 'B');
    expect((await readState(sd)).running).toBe(true);
    await run('Stop', 'A');
    expect((await readState(sd)).running).toBe(false);
  });
  test.each(['no settings file', 'no Interrupt entry', 'a settings file that cannot be read'])('%s: nobody would report the Esc of session A, so the Stop of B unlocks and the changes of A stay pending', async (what) => {
    mark(proj, [proj]);
    if (what === 'no Interrupt entry') installHooks(proj, false);
    if (what.startsWith('a settings')) {
      mkdirSync(join(proj, '.claude'));
      writeFileSync(settingsFilePath(proj), '{ "hooks": ');
    }
    const sd = sdOf(proj);
    for (const f of ['a.txt', 'b.txt']) writeFileSync(join(proj, f), 'old\n');
    const has = (rel: string) => existsSync(baselinePath(sd, rel));
    await run('UserPromptSubmit', 'A');
    const t1 = turnStart(await readState(sd), 'A');
    await editIn(proj, 'a.txt', 'A'); // then Esc, without a hook
    await run('UserPromptSubmit', 'B');
    await editIn(proj, 'b.txt', 'B');
    await run('Stop', 'B');
    const st = await readState(sd);
    expect(st.running).toBe(false);
    expect(st.turns).toMatchObject({ A: { open: false, unfinishedSince: t1 }, B: { open: false } });
    expect(st.turns!.B.unfinishedSince).toBeUndefined();
    expect([has('a.txt'), has('b.txt')]).toEqual([true, true]);
    await run('UserPromptSubmit', 'B');
    expect([has('a.txt'), has('b.txt')]).toEqual([true, false]);
    await run('Stop', 'B');
    expect((await readState(sd)).running).toBe(false);
  });
  test('the unlock write removes only the windows that this Stop closed', async () => {
    mark(proj, [proj]);
    installHooks(proj, true);
    await run('UserPromptSubmit', 'A');
    await run('UserPromptSubmit', 'B');
    await openWindow(proj, 'TB');
    const release = holdDiff();
    const closing = run('Stop', 'B');
    await until(() => diff.mock.calls.length === 1);
    await openWindow(proj, 'TA'); // session A starts a shell call during the diff
    release();
    await closing;
    const st = await readState(sdOf(proj));
    expect(st.running).toBe(true);
    expect(Object.keys(st.calls ?? {})).toEqual(['TA']);
  });
  test('Interrupt plans for 25 seconds: Claude Code kills that hook after 30', async () => {
    mark(proj, [proj]);
    await run('UserPromptSubmit', 'A');
    await openWindow(proj, 'T1');
    await run('Interrupt', 'A');
    expect(diff).toHaveBeenCalledTimes(1);
    const { deadline } = diff.mock.calls[0][3] as { deadline: number };
    expect(deadline - Date.now()).toBeGreaterThan(0);
    expect(deadline - Date.now()).toBeLessThanOrEqual(25_000);
  });
  test('a turn unseen for 30 minutes does not hold the lock', async () => {
    mark(proj, [proj]);
    installHooks(proj, true);
    const sd = sdOf(proj);
    const t0 = Date.now() - 40 * 60_000;
    await run('UserPromptSubmit', 'B');
    await updateState(sd, (st) => ({ ...st, turns: { ...st.turns, A: turn({ startedAt: t0, seenAt: Date.now() - 31 * 60_000 }) } }));
    await run('Stop', 'B');
    const st = await readState(sd);
    expect(st.running).toBe(false);
    expect(st.turns!.A).toMatchObject({ open: false, unfinishedSince: t0 });
  });
  test('a tool call is a sign of life: seenAt moves, and a turn taken for dead is running again', async () => {
    mark(proj, [proj]);
    const sd = sdOf(proj);
    writeFileSync(join(proj, 'a.txt'), 'a\n');
    const seen = Date.now() - 31 * 60_000;
    await writeState(sd, { running: true, turnStartedAt: seen, turns: { A: turn({ startedAt: seen, seenAt: seen }) } });
    await run('UserPromptSubmit', 'B');
    await run('Stop', 'B');
    expect((await readState(sd)).running).toBe(false);
    await editIn(proj, 'a.txt', 'A');
    const st = await readState(sd);
    expect(st.running).toBe(true);
    expect(Date.now() - st.turns!.A.seenAt).toBeLessThan(10_000);
    await run('Stop', 'A');
    expect((await readState(sd)).running).toBe(false);
  });
  test('an Interrupt or StopFailure without a session id changes nothing', async () => {
    mark(proj, [proj]);
    await run('UserPromptSubmit', undefined);
    await run('Interrupt', undefined);
    await run('StopFailure', undefined);
    expect((await readState(sdOf(proj))).running).toBe(true);
    expect(hookLog(proj)).toContain('no session_id');
  });
});

describe('turns in state.json', () => {
  let sd: string;
  beforeEach(async () => {
    sd = await fsp.mkdtemp(join(os.tmpdir(), 'cr-ts-'));
  });
  afterEach(() => fsp.rm(sd, { recursive: true, force: true }));

  test('round trip, also when not running', async () => {
    const turns = { A: turn({ open: false, unfinishedSince: 0, linked: ['/x'] }), B: turn({ open: false }) };
    await writeState(sd, { running: false, turns });
    expect((await readState(sd)).turns).toEqual(turns);
  });
  test('malformed entries and fields are ignored', async () => {
    writeFileSync(
      statePath(sd),
      JSON.stringify({
        running: true,
        updatedAt: 'x',
        turns: { ok: { startedAt: 5, seenAt: 'soon', open: 1, unfinishedSince: -1, linked: ['/x', 3, ''] }, a: null, b: 7, c: { startedAt: 'x' }, d: { startedAt: -1 }, '': turn() },
      }),
    );
    expect((await readState(sd)).turns).toEqual({ ok: { startedAt: 5, seenAt: 5, open: false, linked: ['/x'] } });
    for (const turns of [[], 'x', 3, null, {}]) {
      writeFileSync(statePath(sd), JSON.stringify({ running: false, updatedAt: 'x', turns }));
      expect(await readState(sd)).toEqual({ running: false, updatedAt: 'x' });
    }
  });
});
