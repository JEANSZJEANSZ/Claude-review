import { existsSync, mkdirSync, readFileSync, promises as fsp, writeFileSync } from 'node:fs';
import os from 'node:os';
import path, { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { runHook } from '../../src/hook/hook';
import { writeBaseline } from '../../src/hook/capture';
import { readState, updateState, writeState } from '../../src/hook/state';
import { endAllTurns } from '../../src/hook/turns';
import { keepPendingBaselines } from '../../src/shared/keep';
import { baselinePath, storageDirFor } from '../../src/shared/paths';

let proj: string;
let proj2: string;
let home: string;
let env: NodeJS.ProcessEnv;

beforeEach(async () => {
  proj = await fsp.mkdtemp(join(os.tmpdir(), 'cr-sk-'));
  proj2 = await fsp.mkdtemp(join(os.tmpdir(), 'cr-sk2-'));
  home = await fsp.mkdtemp(join(os.tmpdir(), 'cr-skh-'));
  env = { ...process.env, CLAUDE_REVIEW_HOME: home };
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const d of [proj, proj2, home]) await fsp.rm(d, { recursive: true, force: true });
});

const ups = ['--claude-review', 'UserPromptSubmit'];
const sdOf = (dir: string) => storageDirFor(dir, env);
const has = (dir: string, rel: string) => existsSync(baselinePath(sdOf(dir), rel));
const prompt = (sessionId: string | undefined, dir = proj) =>
  runHook(ups, JSON.stringify(sessionId ? { session_id: sessionId } : {}), { ...env, CLAUDE_PROJECT_DIR: dir });
const hookLog = (dir: string) => {
  const f = join(sdOf(dir), 'hook.log');
  return existsSync(f) ? readFileSync(f, 'utf8') : '';
};

/** A pending change: baseline captured at `at`, stamped with `sessionId` (none: a 0.4.x copy). */
async function pending(dir: string, rel: string, sessionId: string | undefined, at = Date.now()): Promise<void> {
  await writeBaseline(dir, sdOf(dir), rel, Buffer.from('before\n'), sessionId);
  const file = baselinePath(sdOf(dir), rel);
  const rec = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...rec, capturedAt: new Date(at).toISOString() }));
  const p = join(dir, rel);
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, 'after\n');
}

function mark(dir: string, siblings: string[], cfg?: object): void {
  const sd = sdOf(dir);
  mkdirSync(sd, { recursive: true });
  writeFileSync(join(sd, 'root.json'), JSON.stringify({ projectDir: dir, owners: { [String(process.pid)]: { siblings } } }));
  if (cfg) writeFileSync(join(sd, 'config.json'), JSON.stringify(cfg));
}

describe('auto-keep by session id', () => {
  test('two sessions, one folder, interleaved turns: each prompt keeps only its own copies', async () => {
    mark(proj, [proj], { trackBash: false });
    await pending(proj, 'a.txt', 'A');
    await pending(proj, 'b.txt', 'B');
    await prompt('A');
    expect(has(proj, 'a.txt')).toBe(false);
    expect(has(proj, 'b.txt')).toBe(true);
    await prompt('B');
    expect(has(proj, 'b.txt')).toBe(false);
  });

  test('another session mid-turn: its newer copy stays; this session own older copy is kept', async () => {
    mark(proj, [proj], { trackBash: false });
    const t0 = Date.now() - 10_000;
    await pending(proj, 'a.txt', 'A', t0 + 1_000);
    await pending(proj, 'b.txt', 'B', t0 - 1_000);
    await writeState(sdOf(proj), { running: true, lockedBy: 'A', turnStartedAt: t0 });
    await prompt('B');
    expect(has(proj, 'b.txt')).toBe(false);
    expect(has(proj, 'a.txt')).toBe(true);
  });

  test('own copy captured after an interrupted turn started stays pending (0.4.1 rule)', async () => {
    mark(proj, [proj], { trackBash: false });
    const t0 = Date.now() - 10_000;
    await pending(proj, 'a.txt', 'A', t0 + 1_000);
    await writeState(sdOf(proj), { running: true, turnStartedAt: t0 });
    await prompt('A');
    expect(has(proj, 'a.txt')).toBe(true);
  });

  test('own copy captured before the running turn started is kept; an unreadable capture time stays', async () => {
    mark(proj, [proj], { trackBash: false });
    const t0 = Date.now() - 10_000;
    await pending(proj, 'a.txt', 'A', t0 - 1_000);
    await pending(proj, 'bad.txt', 'A');
    const f = baselinePath(sdOf(proj), 'bad.txt');
    writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, 'utf8')), capturedAt: 'garbage' }));
    await writeState(sdOf(proj), { running: true, turnStartedAt: t0 });
    await prompt('A');
    expect(has(proj, 'a.txt')).toBe(false);
    expect(has(proj, 'bad.txt')).toBe(true);
  });

  test('Esc sequence: interrupted changes stay pending through the next turn and are kept after a normal Stop', async () => {
    mark(proj, [proj], { trackBash: false });
    writeFileSync(join(proj, 'a.txt'), 'a0\n');
    writeFileSync(join(proj, 'b.txt'), 'b0\n');
    const e = { ...env, CLAUDE_PROJECT_DIR: proj };
    const edit = (rel: string) => runHook(['--claude-review', 'PreToolUse'], JSON.stringify({ session_id: 'A', tool_name: 'Edit', tool_input: { file_path: join(proj, rel) } }), e);
    await prompt('A');
    await edit('a.txt');
    writeFileSync(join(proj, 'a.txt'), 'a1\n');
    await prompt('A'); // Esc: no Stop
    expect(has(proj, 'a.txt')).toBe(true);
    await edit('b.txt');
    writeFileSync(join(proj, 'b.txt'), 'b1\n');
    await runHook(['--claude-review', 'Stop'], JSON.stringify({ session_id: 'A' }), e);
    expect(has(proj, 'a.txt')).toBe(true);
    expect(has(proj, 'b.txt')).toBe(true);
    await prompt('A');
    expect(has(proj, 'a.txt')).toBe(false);
    expect(has(proj, 'b.txt')).toBe(false);
  });

  test('a prompt while the same session turn is still running: that turn changes stay pending', async () => {
    mark(proj, [proj], { trackBash: false });
    const t0 = Date.now() - 5_000;
    await pending(proj, 'live.txt', 'A', t0 + 100);
    await writeState(sdOf(proj), { running: true, lockedBy: 'A', turnStartedAt: t0 });
    await prompt('A');
    expect(has(proj, 'live.txt')).toBe(true);
  });

  test('two sessions in the session folder: A interrupted, B prompts, A copy stays', async () => {
    mark(proj, [proj], { trackBash: false });
    const t0 = Date.now() - 10_000;
    await pending(proj, 'a-old.txt', 'A', t0 - 1_000);
    await pending(proj, 'a-new.txt', 'A', t0 + 1_000);
    await writeState(sdOf(proj), { running: true, turnStartedAt: t0 });
    await prompt('B');
    expect(has(proj, 'a-old.txt')).toBe(true);
    expect(has(proj, 'a-new.txt')).toBe(true);
  });

  test('running with no recorded start: nothing is kept, whatever the ids', async () => {
    mark(proj, [proj], { trackBash: false });
    await pending(proj, 'a.txt', 'A');
    await pending(proj, 'b.txt', 'B');
    await pending(proj, 'old.txt', undefined);
    await writeState(sdOf(proj), { running: true });
    await prompt('A');
    expect(has(proj, 'a.txt')).toBe(true);
    expect(has(proj, 'b.txt')).toBe(true);
    expect(has(proj, 'old.txt')).toBe(true);
    expect(hookLog(proj)).toContain('pending changes were not auto-kept');
  });

  test('a prompt with no session_id keeps every copy (0.5.0 behavior)', async () => {
    mark(proj, [proj], { trackBash: false });
    await pending(proj, 'a.txt', 'A');
    await pending(proj, 'b.txt', 'B');
    await prompt(undefined);
    expect(has(proj, 'a.txt')).toBe(false);
    expect(has(proj, 'b.txt')).toBe(false);
  });

  test('no prompt keeps the copy of an edit made from the editor, also not one without a session_id', async () => {
    mark(proj, [proj], { trackBash: false });
    await pending(proj, 'edit.txt', 'inline-edit');
    await prompt('A');
    expect(has(proj, 'edit.txt')).toBe(true);
    await prompt(undefined);
    expect(has(proj, 'edit.txt')).toBe(true);
  });

  test('linked folder: own copy kept outside the window, other session copy stays, id-less copies stay', async () => {
    const sd = sdOf(proj);
    const other = sdOf(proj2);
    mark(proj, [proj], { trackBash: false });
    const t0 = Date.now() - 100_000;
    await pending(proj2, 'a.txt', 'A', t0 - 50_000); // outside the window
    await pending(proj2, 'b.txt', 'B', t0 + 100);
    await pending(proj2, 'in.txt', undefined, t0 + 200); // id-less, inside
    await pending(proj2, 'out.txt', undefined, t0 - 50_000); // id-less, outside
    await writeState(sd, { running: false, turnStartedAt: t0, prevTurn: { linked: [other], startedAt: t0, endedAt: t0 + 1_000 } });
    await prompt('A');
    expect(has(proj2, 'a.txt')).toBe(false);
    expect(has(proj2, 'b.txt')).toBe(true);
    expect(has(proj2, 'in.txt')).toBe(true);
    expect(has(proj2, 'out.txt')).toBe(true);
  });

  test('a linked folder edited only by session B: A prompt leaves B copy and B lock alone', async () => {
    const sd = sdOf(proj);
    const other = sdOf(proj2);
    mark(proj, [proj], { trackBash: false });
    const t0 = Date.now() - 100_000;
    await pending(proj2, 'b.txt', 'B', t0 + 100);
    await writeState(other, { running: true, lockedBy: 'B', turnStartedAt: t0 + 50 });
    await writeState(sd, { running: false, turnStartedAt: t0, prevTurn: { linked: [other], startedAt: t0, endedAt: t0 + 1_000 } });
    await prompt('A');
    expect(has(proj2, 'b.txt')).toBe(true);
    expect(await readState(other)).toMatchObject({ running: true, lockedBy: 'B' });
  });

  test('Esc with a linked folder holding an own-id copy: nothing is kept, the folder is only unlocked', async () => {
    const sd = sdOf(proj);
    const other = sdOf(proj2);
    mark(proj, [proj], { trackBash: false });
    const t0 = Date.now() - 10_000;
    await pending(proj2, 'a.txt', 'A', t0 + 100);
    await writeState(other, { running: true, lockedBy: sd, turnStartedAt: t0 });
    await writeState(sd, { running: true, linked: [other], turnStartedAt: t0 });
    await prompt('A');
    expect(has(proj2, 'a.txt')).toBe(true);
    expect((await readState(other)).running).toBe(false);
    expect((await readState(sd)).carry).toEqual({ linked: [other], startedAt: t0 });
  });

  test('failed delete of an own copy is logged and leaves it pending; nothing else is touched', async () => {
    mark(proj, [proj], { trackBash: false });
    await pending(proj, 'a.txt', 'A');
    await pending(proj, 'b.txt', 'B');
    const real = fsp.rm;
    const target = baselinePath(sdOf(proj), 'a.txt');
    vi.spyOn(fsp, 'rm').mockImplementation(async (p, o) => {
      if (String(p) === target) {
        throw Object.assign(new Error('EPERM: simulated'), { code: 'EPERM' });
      }
      return real(p, o);
    });
    await prompt('A');
    expect(has(proj, 'a.txt')).toBe(true);
    expect(has(proj, 'b.txt')).toBe(true);
    expect(hookLog(proj)).toContain('could not be kept');
  });
});

describe('keepPendingBaselines with a sessionId', () => {
  test('ownCapturedIn gates own copies; other sessions and copies without an id are never kept', async () => {
    const sd = sdOf(proj);
    await writeBaseline(proj, sd, 'a.txt', Buffer.from('x'), 'A');
    await writeBaseline(proj, sd, 'b.txt', Buffer.from('x'), 'B');
    await writeBaseline(proj, sd, 'c.txt', Buffer.from('x'));
    const r = await keepPendingBaselines(sd, { sessionId: 'A', ownCapturedIn: () => false, capturedIn: () => true });
    expect(r).toEqual({ kept: 0, skipped: 3, failed: 0 });
  });
  test('only own copies are kept; another session copy and one without an id are skipped', async () => {
    const sd = sdOf(proj);
    await writeBaseline(proj, sd, 'a.txt', Buffer.from('x'), 'A');
    await writeBaseline(proj, sd, 'b.txt', Buffer.from('x'), 'B');
    await writeBaseline(proj, sd, 'c.txt', Buffer.from('x'));
    expect(await keepPendingBaselines(sd, { sessionId: 'A' })).toEqual({ kept: 1, skipped: 2, failed: 0 });
    expect(has(proj, 'b.txt')).toBe(true);
    expect(has(proj, 'c.txt')).toBe(true);
  });
});

describe('nothing from an unfinished turn is kept until a turn ends normally', () => {
  const tick = () => new Promise((r) => setTimeout(r, 5));
  const e = () => ({ ...env, CLAUDE_PROJECT_DIR: proj });
  const edit = async (rel: string, sid = 'A') => {
    writeFileSync(join(proj, rel), 'before\n');
    await runHook(['--claude-review', 'PreToolUse'], JSON.stringify({ session_id: sid, tool_name: 'Edit', tool_input: { file_path: join(proj, rel) } }), e());
    writeFileSync(join(proj, rel), 'after\n');
    await tick();
  };
  const stop = (sid = 'A') => runHook(['--claude-review', 'Stop'], JSON.stringify({ session_id: sid }), e());

  test('Esc twice: the first interrupted turn changes stay pending', async () => {
    mark(proj, [proj], { trackBash: false });
    await prompt('A');
    await tick();
    await edit('a.txt');
    await prompt('A'); // Esc
    await edit('b.txt');
    await prompt('A'); // Esc again
    expect(has(proj, 'a.txt')).toBe(true);
    expect(has(proj, 'b.txt')).toBe(true);
  });

  test('two mid-turn prompts in a row keep nothing of the running turn', async () => {
    mark(proj, [proj], { trackBash: false });
    await prompt('A');
    await tick();
    await edit('a.txt');
    await prompt('A');
    await tick();
    await prompt('A');
    expect(has(proj, 'a.txt')).toBe(true);
  });

  test('three interruptions, a normal Stop, then a prompt keeps everything', async () => {
    mark(proj, [proj], { trackBash: false });
    await prompt('A');
    await tick();
    await edit('a.txt');
    await prompt('A');
    await edit('b.txt');
    await prompt('A');
    await edit('c.txt');
    await stop();
    expect(['a.txt', 'b.txt', 'c.txt'].every((f) => has(proj, f))).toBe(true);
    expect((await readState(sdOf(proj))).unfinishedSince).toBeUndefined();
    await prompt('A');
    expect(['a.txt', 'b.txt', 'c.txt'].some((f) => has(proj, f))).toBe(false);
  });

  test('unfinishedSince survives the turn and is dropped by Stop', async () => {
    mark(proj, [proj], { trackBash: false });
    await prompt('A');
    const t1 = (await readState(sdOf(proj))).turnStartedAt!;
    await tick();
    await prompt('A');
    expect((await readState(sdOf(proj))).unfinishedSince).toBe(t1);
    await edit('a.txt');
    expect((await readState(sdOf(proj))).unfinishedSince).toBe(t1);
    await stop();
    expect((await readState(sdOf(proj))).unfinishedSince).toBeUndefined();
  });

  test("Unlock keeps the crashed turn's changes pending at the next prompt; a normal Stop then frees them", async () => {
    mark(proj, [proj], { trackBash: false });
    const sd = sdOf(proj);
    await prompt('A');
    await tick();
    await edit('a.txt'); // then Claude crashes: no hook ends the turn
    await updateState(sd, endAllTurns); // what Unlock writes
    expect((await readState(sd)).running).toBe(false);
    expect((await readState(sd)).unfinishedSince).toBeUndefined(); // the folder's summary goes with the lock; the turn's own stays
    await prompt('A');
    expect(has(proj, 'a.txt')).toBe(true);
    await stop();
    await prompt('A');
    expect(has(proj, 'a.txt')).toBe(false);
  });

  test('running with no recorded start, then another interruption: nothing is kept until a normal Stop', async () => {
    mark(proj, [proj], { trackBash: false });
    await pending(proj, 'x.txt', 'A');
    await writeState(sdOf(proj), { running: true });
    await prompt('A');
    expect(has(proj, 'x.txt')).toBe(true);
    expect((await readState(sdOf(proj))).unfinishedSince).toBe(0);
    await tick();
    await prompt('A'); // another interruption
    expect(has(proj, 'x.txt')).toBe(true);
    await stop();
    await prompt('A');
    expect(has(proj, 'x.txt')).toBe(false);
  });

  test('A running, B prompts, A prompts mid-turn: A live copies stay', async () => {
    mark(proj, [proj], { trackBash: false });
    const t0 = Date.now() - 10_000;
    await pending(proj, 'a.txt', 'A', t0 + 1_000);
    await writeState(sdOf(proj), { running: true, lockedBy: 'A', turnStartedAt: t0 });
    await prompt('B');
    await tick();
    await prompt('A');
    expect(has(proj, 'a.txt')).toBe(true);
  });
});

describe('turn endings: Interrupt, StopFailure and turns per session', () => {
  const tick = () => new Promise((r) => setTimeout(r, 5));
  const e = () => ({ ...env, CLAUDE_PROJECT_DIR: proj });
  const run = (event: string, sid: string) => runHook(['--claude-review', event], JSON.stringify({ session_id: sid }), e());
  const edit = async (rel: string, sid = 'A') => {
    writeFileSync(join(proj, rel), 'before\n');
    await runHook(['--claude-review', 'PreToolUse'], JSON.stringify({ session_id: sid, tool_name: 'Edit', tool_input: { file_path: join(proj, rel) } }), e());
    writeFileSync(join(proj, rel), 'after\n');
    await tick();
  };

  test.each(['Interrupt', 'StopFailure'])('%s unlocks the folder at once and the next prompt keeps nothing of that turn', async (event) => {
    mark(proj, [proj], { trackBash: false });
    await prompt('A');
    await tick();
    await edit('a.txt');
    await run(event, 'A');
    const st = await readState(sdOf(proj));
    expect(st.running).toBe(false);
    expect(st.turns!.A).toMatchObject({ open: false, unfinishedSince: st.turns!.A.startedAt });
    expect(has(proj, 'a.txt')).toBe(true);
    await prompt('A');
    expect(has(proj, 'a.txt')).toBe(true);
    expect((await readState(sdOf(proj))).running).toBe(true);
  });

  test('changes from before the interrupted turn are still kept by the next prompt', async () => {
    mark(proj, [proj], { trackBash: false });
    await prompt('A');
    await tick();
    await edit('a.txt');
    await run('Interrupt', 'A');
    await pending(proj, 'old.txt', 'A', Date.now() - 60_000);
    await prompt('A');
    expect(has(proj, 'old.txt')).toBe(false);
    expect(has(proj, 'a.txt')).toBe(true);
  });

  test.each(['Interrupt', 'StopFailure'])('%s twice, then a normal Stop, then a prompt keeps everything', async (event) => {
    mark(proj, [proj], { trackBash: false });
    await prompt('A');
    await tick();
    await edit('a.txt');
    await run(event, 'A');
    await prompt('A');
    await tick();
    await edit('b.txt');
    await run(event, 'A');
    await prompt('A');
    expect([has(proj, 'a.txt'), has(proj, 'b.txt')]).toEqual([true, true]);
    await edit('c.txt');
    await run('Stop', 'A');
    expect(['a.txt', 'b.txt', 'c.txt'].every((f) => has(proj, f))).toBe(true);
    await prompt('A');
    expect(['a.txt', 'b.txt', 'c.txt'].some((f) => has(proj, f))).toBe(false);
  });

  test('Interrupt of a turn that an older version began keeps only what it captured pending', async () => {
    mark(proj, [proj], { trackBash: false });
    const t0 = Date.now() - 10_000;
    await pending(proj, 'before.txt', 'A', t0 - 1_000);
    await pending(proj, 'after.txt', 'A', t0 + 1_000);
    await writeState(sdOf(proj), { running: true, turnStartedAt: t0 }); // an older version's turn, interrupted after the update
    await run('Interrupt', 'A');
    expect((await readState(sdOf(proj))).running).toBe(false);
    await prompt('A');
    expect(has(proj, 'before.txt')).toBe(false);
    expect(has(proj, 'after.txt')).toBe(true);
  });

  test('two sessions: a normal Stop of B neither unlocks A nor frees the changes of the interrupted A', async () => {
    mark(proj, [proj], { trackBash: false });
    await prompt('A');
    await tick();
    await edit('a.txt', 'A');
    await run('Interrupt', 'A');
    await prompt('B');
    await tick();
    await edit('b.txt', 'B');
    await run('Stop', 'B');
    await prompt('A');
    expect(has(proj, 'a.txt')).toBe(true); // 0.6.0 had one marker per folder, and B's Stop dropped it
    expect(has(proj, 'b.txt')).toBe(true);
    await run('Stop', 'A');
    await prompt('B');
    expect(has(proj, 'b.txt')).toBe(false);
    expect(has(proj, 'a.txt')).toBe(true);
  });

  test('a finished turn is kept by the next prompt of its session while another session is mid-turn', async () => {
    mark(proj, [proj], { trackBash: false });
    await prompt('A');
    await tick();
    await prompt('B');
    await tick();
    await edit('a.txt', 'A'); // captured after B's turn began
    await edit('b.txt', 'B');
    await run('Stop', 'A');
    await prompt('A');
    expect(has(proj, 'a.txt')).toBe(false);
    expect(has(proj, 'b.txt')).toBe(true);
  });

  test('state.json from 0.6.0 (no turns) unlocks at Stop and keeps by the 0.6.0 rule', async () => {
    mark(proj, [proj], { trackBash: false });
    const sd = sdOf(proj);
    const t0 = Date.now() - 20_000;
    const old = { running: true, updatedAt: 'x', turnStartedAt: t0 + 10_000, unfinishedSince: t0 };
    await pending(proj, 'older.txt', 'A', t0 - 1_000);
    await pending(proj, 'first.txt', 'A', t0 + 1_000);
    await pending(proj, 'second.txt', 'A', t0 + 11_000);
    writeFileSync(join(sd, 'state.json'), JSON.stringify(old));
    await prompt('A'); // the old turn was interrupted
    expect([has(proj, 'older.txt'), has(proj, 'first.txt'), has(proj, 'second.txt')]).toEqual([false, true, true]);
    writeFileSync(join(sd, 'state.json'), JSON.stringify(old));
    await run('Stop', 'A'); // the old turn ended normally
    expect((await readState(sd)).running).toBe(false);
    await prompt('A');
    expect([has(proj, 'first.txt'), has(proj, 'second.txt')]).toEqual([false, false]);
  });

  test("own copies of an interrupted turn in a linked folder stay pending after another session's normal Stop", async () => {
    const sd = sdOf(proj);
    const other = sdOf(proj2);
    mark(proj, [proj], { trackBash: false });
    const t0 = Date.now() - 10_000;
    await pending(proj2, 'a.txt', 'A', t0 + 100);
    await pending(proj2, 'a-old.txt', 'A', t0 - 100);
    const turns = { A: { startedAt: t0, seenAt: t0, open: false, unfinishedSince: t0 }, B: { startedAt: t0 + 50, seenAt: t0, open: false } };
    await writeState(sd, { running: false, turnStartedAt: t0 + 50, turns, prevTurn: { linked: [other], startedAt: t0 + 50, endedAt: t0 + 1_000, starts: { [other]: t0 } } });
    await prompt('A');
    expect(has(proj2, 'a.txt')).toBe(true);
    expect(has(proj2, 'a-old.txt')).toBe(false);
  });
});

describe('a copy without a session id (made before 0.6.0)', () => {
  const e = () => ({ ...env, CLAUDE_PROJECT_DIR: proj });
  const stop = () => runHook(['--claude-review', 'Stop'], JSON.stringify({ session_id: 'A' }), e());
  const raw = (rel: string, dir = proj) => readFileSync(baselinePath(sdOf(dir), rel), 'utf8');

  test('survives prompts and a Stop in the own folder, unchanged', async () => {
    mark(proj, [proj], { trackBash: false });
    await pending(proj, 'old.txt', undefined, Date.now() - 60_000);
    await pending(proj, 'own.txt', 'A', Date.now() - 60_000);
    const before = raw('old.txt');
    await prompt('A');
    expect(has(proj, 'own.txt')).toBe(false);
    await stop();
    await prompt('A');
    await prompt('B');
    expect(raw('old.txt')).toBe(before);
    expect(readFileSync(join(proj, 'old.txt'), 'utf8')).toBe('after\n');
  });

  test('survives a prompt in a linked folder, inside and outside the previous turn', async () => {
    mark(proj, [proj], { trackBash: false });
    const t0 = Date.now() - 10_000;
    await pending(proj2, 'in.txt', undefined, t0 + 100);
    await pending(proj2, 'out.txt', undefined, t0 - 50_000);
    await writeState(sdOf(proj), { running: false, turnStartedAt: t0, prevTurn: { linked: [sdOf(proj2)], startedAt: t0, endedAt: t0 + 1_000 } });
    await prompt('A');
    expect([has(proj2, 'in.txt'), has(proj2, 'out.txt')]).toEqual([true, true]);
  });

  test('a state.json from 0.7.1 with prevTurn: own copies in the linked folder are kept, id-less ones stay', async () => {
    mark(proj, [proj], { trackBash: false });
    const sd = sdOf(proj);
    const t0 = Date.now() - 10_000;
    await pending(proj2, 'own.txt', 'A', t0 + 100);
    await pending(proj2, 'old.txt', undefined, t0 + 100);
    const turns = { A: { startedAt: t0, seenAt: t0 + 1_000, open: false } };
    const prevTurn = { linked: [sdOf(proj2)], startedAt: t0, endedAt: t0 + 1_000 };
    writeFileSync(join(sd, 'state.json'), JSON.stringify({ running: false, updatedAt: 'x', turnStartedAt: t0, turns, prevTurn }));
    await prompt('A');
    expect([has(proj2, 'own.txt'), has(proj2, 'old.txt')]).toEqual([false, true]);
    expect((await readState(sd)).prevTurn).toBeUndefined();
  });

  test('a state.json from 0.7.1 with carry: after a normal Stop own copies are kept, id-less ones stay', async () => {
    mark(proj, [proj], { trackBash: false });
    const sd = sdOf(proj);
    const t0 = Date.now() - 10_000;
    await pending(proj2, 'own.txt', 'A', t0 + 100);
    await pending(proj2, 'old.txt', undefined, t0 + 100);
    const turns = { A: { startedAt: t0 + 500, seenAt: Date.now(), open: true, unfinishedSince: t0 } };
    const carry = { linked: [sdOf(proj2)], startedAt: t0 };
    writeFileSync(join(sd, 'state.json'), JSON.stringify({ running: true, updatedAt: 'x', turnStartedAt: t0 + 500, unfinishedSince: t0, turns, carry }));
    await stop();
    expect((await readState(sd)).prevTurn?.linked).toEqual([sdOf(proj2)]);
    await prompt('A');
    expect([has(proj2, 'own.txt'), has(proj2, 'old.txt')]).toEqual([false, true]);
  });

  test('a prompt that has no session id itself still keeps it: a hook without one stamps no id on its copies', async () => {
    mark(proj, [proj], { trackBash: false });
    writeFileSync(join(proj, 'a.txt'), 'a0\n');
    await prompt(undefined);
    await runHook(['--claude-review', 'PreToolUse'], JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: join(proj, 'a.txt') } }), e());
    writeFileSync(join(proj, 'a.txt'), 'a1\n');
    expect(JSON.parse(raw('a.txt')).sessionId).toBeUndefined();
    await runHook(['--claude-review', 'Stop'], '{}', e());
    await prompt(undefined);
    expect(has(proj, 'a.txt')).toBe(false);
  });
});
