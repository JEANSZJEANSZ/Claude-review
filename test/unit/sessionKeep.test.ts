import { existsSync, mkdirSync, readFileSync, promises as fsp, writeFileSync } from 'node:fs';
import os from 'node:os';
import path, { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { runHook } from '../../src/hook/hook';
import { writeBaseline } from '../../src/hook/capture';
import { writeState } from '../../src/hook/state';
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

  test('own copy captured after an interrupted turn started is kept (the id decides, not the time)', async () => {
    mark(proj, [proj], { trackBash: false });
    const t0 = Date.now() - 10_000;
    await pending(proj, 'a.txt', 'A', t0 + 1_000);
    await writeState(sdOf(proj), { running: true, turnStartedAt: t0 });
    await prompt('A');
    expect(has(proj, 'a.txt')).toBe(false);
  });

  test('running with no recorded start: only own copies (by id) are kept when the prompt has an id', async () => {
    mark(proj, [proj], { trackBash: false });
    await pending(proj, 'a.txt', 'A');
    await pending(proj, 'b.txt', 'B');
    await pending(proj, 'old.txt', undefined);
    await writeState(sdOf(proj), { running: true });
    await prompt('A');
    expect(has(proj, 'a.txt')).toBe(false);
    expect(has(proj, 'b.txt')).toBe(true);
    expect(has(proj, 'old.txt')).toBe(true);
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
  test('own and id-less copies are kept, another session copy is skipped', async () => {
    const sd = sdOf(proj);
    await writeBaseline(proj, sd, 'a.txt', Buffer.from('x'), 'A');
    await writeBaseline(proj, sd, 'b.txt', Buffer.from('x'), 'B');
    await writeBaseline(proj, sd, 'c.txt', Buffer.from('x'));
    expect(await keepPendingBaselines(sd, { sessionId: 'A' })).toEqual({ kept: 2, skipped: 1, failed: 0 });
    expect(has(proj, 'b.txt')).toBe(true);
  });
});
