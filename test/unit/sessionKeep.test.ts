import { existsSync, mkdirSync, readFileSync, promises as fsp, writeFileSync } from 'node:fs';
import os from 'node:os';
import path, { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { runHook } from '../../src/hook/hook';
import { writeBaseline } from '../../src/hook/capture';
import { readState, writeState } from '../../src/hook/state';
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

  test('a 0.4.x copy with no id still follows the time rule', async () => {
    mark(proj, [proj], { trackBash: false });
    const t0 = Date.now() - 10_000;
    await pending(proj, 'before.txt', undefined, t0 - 1_000);
    await pending(proj, 'after.txt', undefined, t0 + 1_000);
    await writeState(sdOf(proj), { running: true, turnStartedAt: t0 });
    await prompt('A');
    expect(has(proj, 'before.txt')).toBe(false);
    expect(has(proj, 'after.txt')).toBe(true);
    await writeState(sdOf(proj), { running: false });
    await prompt('A');
    expect(has(proj, 'after.txt')).toBe(false);
  });

  test('mixed: the id-less copy is kept, the other session copy stays', async () => {
    mark(proj, [proj], { trackBash: false });
    await pending(proj, 'old.txt', undefined);
    await pending(proj, 'b.txt', 'B');
    await prompt('A');
    expect(has(proj, 'old.txt')).toBe(false);
    expect(has(proj, 'b.txt')).toBe(true);
  });

  test('a prompt with no session_id keeps every copy (0.5.0 behavior)', async () => {
    mark(proj, [proj], { trackBash: false });
    await pending(proj, 'a.txt', 'A');
    await pending(proj, 'b.txt', 'B');
    await prompt(undefined);
    expect(has(proj, 'a.txt')).toBe(false);
    expect(has(proj, 'b.txt')).toBe(false);
  });

  test('linked folder: own copy kept outside the window, other session copy stays, id-less copy only inside the window', async () => {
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
    expect(has(proj2, 'in.txt')).toBe(false);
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
  test('ownCapturedIn gates only own copies; capturedIn gates id-less ones; other sessions never kept', async () => {
    const sd = sdOf(proj);
    await writeBaseline(proj, sd, 'a.txt', Buffer.from('x'), 'A');
    await writeBaseline(proj, sd, 'b.txt', Buffer.from('x'), 'B');
    await writeBaseline(proj, sd, 'c.txt', Buffer.from('x'));
    const r = await keepPendingBaselines(sd, { sessionId: 'A', ownCapturedIn: () => false, capturedIn: () => true });
    expect(r).toEqual({ kept: 1, skipped: 2, failed: 0 });
    expect(has(proj, 'c.txt')).toBe(false);
  });
  test('own and id-less copies are kept, another session copy is skipped', async () => {
    const sd = sdOf(proj);
    await writeBaseline(proj, sd, 'a.txt', Buffer.from('x'), 'A');
    await writeBaseline(proj, sd, 'b.txt', Buffer.from('x'), 'B');
    await writeBaseline(proj, sd, 'c.txt', Buffer.from('x'));
    expect(await keepPendingBaselines(sd, { sessionId: 'A' })).toEqual({ kept: 2, skipped: 1, failed: 0 });
    expect(has(proj, 'b.txt')).toBe(true);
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

  test('the Unlock write, writeState(dir, false), drops unfinishedSince', async () => {
    const sd = sdOf(proj);
    await writeState(sd, { running: true, turnStartedAt: 1_000, unfinishedSince: 500 });
    expect((await readState(sd)).unfinishedSince).toBe(500);
    await writeState(sd, false);
    expect((await readState(sd)).unfinishedSince).toBeUndefined();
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
