import { existsSync, mkdirSync, readFileSync, promises as fsp, writeFileSync } from 'node:fs';
import os from 'node:os';
import path, { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { linkedKeepWindows, runHook } from '../../src/hook/hook';
import { writeBaseline } from '../../src/hook/capture';
import { readState, writeState } from '../../src/hook/state';
import { keepPendingBaselines } from '../../src/shared/keep';
import { baselinePath, storageDirFor } from '../../src/shared/paths';
import { ReviewStore } from '../../src/store/store';
import { nodeFileIO } from '../../src/store/io';

let proj: string;
let proj2: string;
let home: string;
let env: NodeJS.ProcessEnv;

beforeEach(async () => {
  proj = await fsp.mkdtemp(join(os.tmpdir(), 'cr-ak-'));
  proj2 = await fsp.mkdtemp(join(os.tmpdir(), 'cr-ak2-'));
  home = await fsp.mkdtemp(join(os.tmpdir(), 'cr-akh-'));
  env = { ...process.env, CLAUDE_REVIEW_HOME: home };
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const d of [proj, proj2, home]) await fsp.rm(d, { recursive: true, force: true });
});

const ups = ['--claude-review', 'UserPromptSubmit'];
const pre = ['--claude-review', 'PreToolUse'];
const stop = ['--claude-review', 'Stop'];
const sdOf = (dir: string) => storageDirFor(dir, env);

function write(dir: string, rel: string, text: string): void {
  const p = join(dir, rel);
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, text);
}
const read = (dir: string, rel: string) => readFileSync(join(dir, rel), 'utf8');
const hasBaseline = (dir: string, rel: string) => existsSync(baselinePath(sdOf(dir), rel));

/** A pending change: baseline `before` (captured at `at`), file now `after`. */
async function pending(dir: string, rel: string, before: string, after: string, at = Date.now()): Promise<void> {
  await writeBaseline(dir, sdOf(dir), rel, Buffer.from(before));
  const file = baselinePath(sdOf(dir), rel);
  const rec = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...rec, capturedAt: new Date(at).toISOString() }));
  write(dir, rel, after);
}

function mark(dir: string, siblings: string[], cfg?: object): void {
  const sd = sdOf(dir);
  mkdirSync(sd, { recursive: true });
  writeFileSync(join(sd, 'root.json'), JSON.stringify({ projectDir: dir, owners: { [String(process.pid)]: { siblings } } }));
  if (cfg) writeFileSync(join(sd, 'config.json'), JSON.stringify(cfg));
}

const hookLog = (dir: string) => {
  const f = join(sdOf(dir), 'hook.log');
  return existsSync(f) ? readFileSync(f, 'utf8') : '';
};

describe('auto-keep at UserPromptSubmit', () => {
  test('pending baselines in the session folder are deleted; files on disk are unchanged; one log line', async () => {
    mark(proj, [proj], { trackBash: false });
    await pending(proj, 'a.txt', 'a0\n', 'a1\n');
    await pending(proj, 'dir/b.txt', 'b0\n', 'b1\n');
    await pending(proj, 'new.txt', '', 'created\n');
    await runHook(ups, '{}', { ...env, CLAUDE_PROJECT_DIR: proj });
    expect(hasBaseline(proj, 'a.txt')).toBe(false);
    expect(hasBaseline(proj, 'dir/b.txt')).toBe(false);
    expect(hasBaseline(proj, 'new.txt')).toBe(false);
    expect(read(proj, 'a.txt')).toBe('a1\n');
    expect(read(proj, 'dir/b.txt')).toBe('b1\n');
    expect(read(proj, 'new.txt')).toBe('created\n');
    expect(hookLog(proj)).toContain('UserPromptSubmit auto-kept 3 pending file(s) from the previous prompt');
    expect((await readState(sdOf(proj))).running).toBe(true);
  });

  test('a store watching the folder shows zero pending after the hook runs', async () => {
    mark(proj, [proj], { trackBash: false });
    await pending(proj, 'a.txt', 'a0\n', 'a1\n');
    const store = new ReviewStore({ projectDir: proj, storageDir: sdOf(proj), io: nodeFileIO });
    await store.refresh();
    expect(store.files.map((f) => f.relPath)).toEqual(['a.txt']);
    await runHook(ups, '{}', { ...env, CLAUDE_PROJECT_DIR: proj });
    await store.refresh();
    expect(store.files).toEqual([]);
    expect(store.running).toBe(true);
  });

  test('no pending changes: nothing logged about auto-keep', async () => {
    mark(proj, [proj], { trackBash: false });
    await runHook(ups, '{}', { ...env, CLAUDE_PROJECT_DIR: proj });
    expect(hookLog(proj)).not.toContain('auto-kept');
  });

  test('a linked folder this session edited in the previous turn is auto-kept; older changes there are not', async () => {
    mark(proj, [proj, proj2], { trackBash: false });
    mark(proj2, [proj, proj2]);
    const e = { ...env, CLAUDE_PROJECT_DIR: proj };
    await pending(proj2, 'own.txt', 'o0\n', 'o1\n', Date.now() - 60_000); // proj2's own earlier session
    write(proj2, 'b.ts', 'b0\n');
    await runHook(ups, '{}', e);
    await runHook(pre, JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: join(proj2, 'b.ts') } }), e);
    write(proj2, 'b.ts', 'b1\n');
    await runHook(stop, '{}', e);
    expect(hasBaseline(proj2, 'b.ts')).toBe(true);
    const st = await readState(sdOf(proj));
    expect(st.linked).toBeUndefined();
    expect(st.prevTurn?.linked).toEqual([sdOf(proj2)]);
    await runHook(ups, '{}', e);
    expect(hasBaseline(proj2, 'b.ts')).toBe(false);
    expect(read(proj2, 'b.ts')).toBe('b1\n');
    expect(hasBaseline(proj2, 'own.txt')).toBe(true);
    expect(read(proj2, 'own.txt')).toBe('o1\n');
    expect(hookLog(proj)).toContain(`auto-kept 1 pending file(s) from the previous prompt in ${proj2}`);
    expect(hookLog(proj2)).toContain('auto-kept 1 pending file(s) from the previous prompt');
    expect((await readState(sdOf(proj))).prevTurn).toBeUndefined(); // consumed by the reset
  });

  test('a linked folder left locked by a Stop that never ran (Esc) is only unlocked; its changes stay pending and are carried', async () => {
    const sd = sdOf(proj);
    const other = sdOf(proj2);
    mark(proj, [proj], { trackBash: false });
    const t0 = Date.now() - 1000;
    await pending(proj2, 'x.txt', 'x0\n', 'x1\n', t0 + 10);
    await writeState(other, { running: true, lockedBy: sd, turnStartedAt: t0 });
    await writeState(sd, { running: true, linked: [other], turnStartedAt: t0 });
    await runHook(ups, '{}', { ...env, CLAUDE_PROJECT_DIR: proj });
    expect(hasBaseline(proj2, 'x.txt')).toBe(true);
    expect(read(proj2, 'x.txt')).toBe('x1\n');
    expect((await readState(other)).running).toBe(false);
    expect((await readState(sd)).carry).toEqual({ linked: [other], startedAt: t0 });
    expect(hookLog(proj)).toContain('did not reach Stop');
  });

  test('a folder with pending changes of another running session is untouched', async () => {
    const sd = sdOf(proj);
    const other = sdOf(proj2);
    mark(proj, [proj], { trackBash: false });
    const t0 = Date.now() - 1000;
    await pending(proj2, 'y.txt', 'y0\n', 'y1\n', t0 + 10); // inside our previous turn's window, but the folder is busy
    await writeState(other, { running: true, lockedBy: 'another-session', turnStartedAt: t0 + 5 });
    await writeState(sd, { running: false, turnStartedAt: t0, prevTurn: { linked: [other], startedAt: t0, endedAt: Date.now() } });
    await runHook(ups, '{}', { ...env, CLAUDE_PROJECT_DIR: proj });
    expect(hasBaseline(proj2, 'y.txt')).toBe(true);
    expect(await readState(other)).toMatchObject({ running: true, lockedBy: 'another-session' });
    expect(hookLog(proj)).toContain('auto-keep skipped');
  });

  test("a folder running its own session (no lockedBy) is untouched", async () => {
    const sd = sdOf(proj);
    const other = sdOf(proj2);
    mark(proj, [proj], { trackBash: false });
    const t0 = Date.now() - 1000;
    await pending(proj2, 'z.txt', 'z0\n', 'z1\n', t0 + 10);
    await writeState(other, { running: true, turnStartedAt: t0 + 5 });
    await writeState(sd, { running: false, turnStartedAt: t0, prevTurn: { linked: [other], startedAt: t0, endedAt: Date.now() } });
    await runHook(ups, '{}', { ...env, CLAUDE_PROJECT_DIR: proj });
    expect(hasBaseline(proj2, 'z.txt')).toBe(true);
  });

  test('a folder not edited by this session keeps its pending changes', async () => {
    mark(proj, [proj, proj2], { trackBash: false });
    mark(proj2, [proj, proj2]);
    await pending(proj2, 'p.txt', 'p0\n', 'p1\n');
    await runHook(ups, '{}', { ...env, CLAUDE_PROJECT_DIR: proj });
    expect(hasBaseline(proj2, 'p.txt')).toBe(true);
  });

  test("a linked folder whose own later turn began inside the window keeps that turn's changes", async () => {
    const sd = sdOf(proj);
    const other = sdOf(proj2);
    mark(proj, [proj], { trackBash: false });
    const t0 = Date.now() - 10_000;
    await pending(proj2, 'ours.txt', 'a\n', 'b\n', t0 + 100);
    await pending(proj2, 'theirs.txt', 'c\n', 'd\n', t0 + 5_000);
    await writeState(other, { running: false, turnStartedAt: t0 + 4_000 }); // proj2's own turn, finished
    await writeState(sd, { running: false, turnStartedAt: t0, prevTurn: { linked: [other], startedAt: t0, endedAt: Date.now() } });
    await runHook(ups, '{}', { ...env, CLAUDE_PROJECT_DIR: proj });
    expect(hasBaseline(proj2, 'ours.txt')).toBe(false);
    expect(hasBaseline(proj2, 'theirs.txt')).toBe(true);
  });

  test('session folder held by another running session: only changes from before its turn are kept', async () => {
    const sd = sdOf(proj);
    mark(proj, [proj], { trackBash: false });
    const t0 = Date.now() - 10_000;
    await pending(proj, 'old.txt', '0\n', '1\n', t0 - 1_000);
    await pending(proj, 'live.txt', '2\n', '3\n', t0 + 1_000);
    await writeState(sd, { running: true, lockedBy: 'another-session', turnStartedAt: t0 });
    await runHook(ups, '{}', { ...env, CLAUDE_PROJECT_DIR: proj });
    expect(hasBaseline(proj, 'old.txt')).toBe(false);
    expect(hasBaseline(proj, 'live.txt')).toBe(true);
  });

  test('Esc (turn still running, Stop never fired): its changes stay pending into the new review; older ones are kept', async () => {
    mark(proj, [proj], { trackBash: false });
    const e = { ...env, CLAUDE_PROJECT_DIR: proj };
    await pending(proj, 'older.txt', 'o0\n', 'o1\n', Date.now() - 60_000); // from an earlier, finished turn
    await new Promise((r) => setTimeout(r, 5));
    write(proj, 'esc.txt', 'e0\n');
    await runHook(ups, '{}', e); // the turn that gets interrupted
    expect(hasBaseline(proj, 'older.txt')).toBe(false); // kept by this prompt
    await pending(proj, 'older2.txt', 'p0\n', 'p1\n', Date.now() - 60_000);
    await runHook(pre, JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: join(proj, 'esc.txt') } }), e);
    write(proj, 'esc.txt', 'e1\n');
    // Esc: no Stop. The next prompt:
    await runHook(ups, '{}', e);
    expect(hasBaseline(proj, 'esc.txt')).toBe(true);
    expect(hasBaseline(proj, 'older2.txt')).toBe(false);
    expect(hookLog(proj)).toContain('a turn is still running here; its changes stay pending');
    const store = new ReviewStore({ projectDir: proj, storageDir: sdOf(proj), io: nodeFileIO });
    await store.refresh();
    expect(store.files.map((f) => f.relPath)).toEqual(['esc.txt']);
    // The next normal prompt after a Stop keeps it.
    await runHook(stop, '{}', e);
    await runHook(ups, '{}', e);
    expect(hasBaseline(proj, 'esc.txt')).toBe(false);
    expect(read(proj, 'esc.txt')).toBe('e1\n');
  });

  test('another session mid-turn in the same folder keeps its fresh baselines', async () => {
    const sd = sdOf(proj);
    mark(proj, [proj], { trackBash: false });
    const t0 = Date.now() - 5_000;
    await pending(proj, 'before.txt', '0\n', '1\n', t0 - 1_000);
    await pending(proj, 'theirs.txt', '2\n', '3\n', t0 + 1_000);
    await writeState(sd, { running: true, turnStartedAt: t0 }); // session C's live turn, same folder, no lockedBy
    await runHook(ups, '{}', { ...env, CLAUDE_PROJECT_DIR: proj });
    expect(hasBaseline(proj, 'before.txt')).toBe(false);
    expect(hasBaseline(proj, 'theirs.txt')).toBe(true);
  });

  test('a running turn with no recorded start: nothing in the session folder is auto-kept', async () => {
    const sd = sdOf(proj);
    mark(proj, [proj], { trackBash: false });
    await pending(proj, 'a.txt', '0\n', '1\n', Date.now() - 60_000);
    mkdirSync(sd, { recursive: true });
    writeFileSync(join(sd, 'state.json'), JSON.stringify({ running: true, updatedAt: 'x' })); // 0.4.0-era / legacy
    await runHook(ups, '{}', { ...env, CLAUDE_PROJECT_DIR: proj });
    expect(hasBaseline(proj, 'a.txt')).toBe(true);
    expect(hookLog(proj)).toContain('with no recorded start; pending changes were not auto-kept');
  });

  test('a 0.4.0 state with linked but no prevTurn: linked folders are unlocked and nothing there is kept', async () => {
    const sd = sdOf(proj);
    const other = sdOf(proj2);
    mark(proj, [proj], { trackBash: false });
    const t0 = Date.now() - 5_000;
    await pending(proj2, 'ours.txt', 'a\n', 'b\n', t0 + 100);
    await pending(proj2, 'old.txt', 'c\n', 'd\n', t0 - 60_000);
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, 'state.json'), JSON.stringify({ running: true, updatedAt: 'x', turnStartedAt: t0, lockedBy: sd }));
    writeFileSync(join(sd, 'state.json'), JSON.stringify({ running: true, updatedAt: 'x', turnStartedAt: t0, linked: [other] }));
    await runHook(ups, '{}', { ...env, CLAUDE_PROJECT_DIR: proj });
    expect((await readState(other)).running).toBe(false);
    expect(hasBaseline(proj2, 'ours.txt')).toBe(true);
    expect(hasBaseline(proj2, 'old.txt')).toBe(true);
    // without a turn start the link is only unlocked and not carried
    await writeState(other, { running: true, lockedBy: sd });
    writeFileSync(join(sd, 'state.json'), JSON.stringify({ running: false, updatedAt: 'x', linked: [other] }));
    await runHook(ups, '{}', { ...env, CLAUDE_PROJECT_DIR: proj });
    expect((await readState(other)).running).toBe(false);
    expect((await readState(sd)).carry).toBeUndefined();
  });

  test('Esc after a routed edit into another folder: the next prompt leaves it pending; the prompt after a normal Stop keeps it', async () => {
    mark(proj, [proj, proj2], { trackBash: false });
    mark(proj2, [proj, proj2]);
    const e = { ...env, CLAUDE_PROJECT_DIR: proj };
    const other = sdOf(proj2);
    await pending(proj2, 'own.txt', 'o0\n', 'o1\n', Date.now() - 60_000); // proj2's own older change: never ours
    write(proj2, 'r.ts', 'r0\n');
    await runHook(ups, '{}', e);
    await runHook(pre, JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: join(proj2, 'r.ts') } }), e);
    write(proj2, 'r.ts', 'r1\n');
    expect((await readState(other)).lockedBy).toBe(sdOf(proj));
    // Esc: no Stop. Next prompt:
    await runHook(ups, '{}', e);
    expect(hasBaseline(proj2, 'r.ts')).toBe(true);
    expect((await readState(other)).running).toBe(false);
    const store = new ReviewStore({ projectDir: proj2, storageDir: other, io: nodeFileIO });
    await store.refresh();
    expect(store.files.map((f) => f.relPath)).toEqual(['own.txt', 'r.ts']);
    // That turn ends normally (no further edits in proj2): its Stop carries proj2 into prevTurn.
    await runHook(stop, '{}', e);
    const st = await readState(sdOf(proj));
    expect(st.carry).toBeUndefined();
    expect(st.prevTurn?.linked).toEqual([other]);
    await runHook(ups, '{}', e);
    expect(hasBaseline(proj2, 'r.ts')).toBe(false);
    expect(read(proj2, 'r.ts')).toBe('r1\n');
    expect(hasBaseline(proj2, 'own.txt')).toBe(true);
  });

  test('Esc after a routed edit into another folder, then the next turn edits it again and Stops: the next prompt keeps both', async () => {
    mark(proj, [proj, proj2], { trackBash: false });
    mark(proj2, [proj, proj2]);
    const e = { ...env, CLAUDE_PROJECT_DIR: proj };
    const other = sdOf(proj2);
    await pending(proj2, 'own.txt', 'o0\n', 'o1\n', Date.now() - 60_000); // proj2's own older change: never ours
    write(proj2, 'r.ts', 'r0\n');
    write(proj2, 's.ts', 's0\n');
    await runHook(ups, '{}', e);
    await runHook(pre, JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: join(proj2, 'r.ts') } }), e);
    write(proj2, 'r.ts', 'r1\n');
    // Esc: no Stop. Next prompt ("continue"), which edits proj2 again:
    await new Promise((r) => setTimeout(r, 5)); // a distinct turn start
    await runHook(ups, '{}', e);
    expect((await readState(sdOf(proj))).carry?.linked).toEqual([other]);
    await runHook(pre, JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: join(proj2, 's.ts') } }), e);
    write(proj2, 's.ts', 's1\n');
    const turn2 = (await readState(sdOf(proj))).turnStartedAt;
    expect((await readState(other)).turnStartedAt).toBe(turn2);
    await runHook(stop, '{}', e);
    expect(hasBaseline(proj2, 'r.ts')).toBe(true);
    expect(hasBaseline(proj2, 's.ts')).toBe(true);
    await runHook(ups, '{}', e);
    expect(hasBaseline(proj2, 'r.ts')).toBe(false);
    expect(hasBaseline(proj2, 's.ts')).toBe(false);
    expect(read(proj2, 'r.ts')).toBe('r1\n');
    expect(read(proj2, 's.ts')).toBe('s1\n');
    expect(hasBaseline(proj2, 'own.txt')).toBe(true);
  });

  test("a carried folder's window still ends at another session's later turn there", async () => {
    const sd = sdOf(proj);
    const other = sdOf(proj2);
    mark(proj, [proj], { trackBash: false });
    const t0 = Date.now() - 10_000;
    await pending(proj2, 'ours.txt', 'a\n', 'b\n', t0 + 100); // the Esc'd turn's edit
    await pending(proj2, 'theirs.txt', 'c\n', 'd\n', t0 + 5_000); // another session's turn, after our next turn began
    await writeState(other, { running: false, turnStartedAt: t0 + 4_000 }); // that other turn, finished
    await writeState(sd, { running: false, turnStartedAt: t0 + 3_000, prevTurn: { linked: [other], startedAt: t0 + 3_000, endedAt: Date.now(), starts: { [other]: t0 } } });
    await runHook(ups, '{}', { ...env, CLAUDE_PROJECT_DIR: proj });
    expect(hasBaseline(proj2, 'ours.txt')).toBe(false);
    expect(hasBaseline(proj2, 'theirs.txt')).toBe(true);
  });

  test('two Escs in a row: carried folders accumulate with the earliest start', async () => {
    const sd = sdOf(proj);
    const a = join(home, 'linkA');
    const b = join(home, 'linkB');
    mark(proj, [proj], { trackBash: false });
    await writeState(sd, { running: true, turnStartedAt: 300, linked: [b], carry: { linked: [a], startedAt: 100 } });
    await runHook(ups, '{}', { ...env, CLAUDE_PROJECT_DIR: proj });
    expect((await readState(sd)).carry).toEqual({ linked: [a, b], startedAt: 100 });
  });

  test("Stop: another session that locks the session folder meanwhile keeps its lock; prevTurn is still recorded", async () => {
    const sd = sdOf(proj);
    const l1 = sdOf(proj2);
    mark(proj, [proj], { trackBash: false });
    const t0 = Date.now() - 1_000;
    await writeState(l1, { running: true, lockedBy: sd, turnStartedAt: t0 });
    await writeState(sd, { running: true, linked: [l1], turnStartedAt: t0 });
    const realRename = fsp.rename;
    let injected = false;
    vi.spyOn(fsp, 'rename').mockImplementation(async (a, b) => {
      await realRename(a, b);
      // right after the linked folder is unlocked (the session folder was unlocked before it), another session locks sd
      if (!injected && path.resolve(String(b)) === path.resolve(join(l1, 'state.json'))) {
        injected = true;
        await writeState(sd, { running: true, lockedBy: 'another-session', turnStartedAt: t0 + 500 });
      }
    });
    await runHook(stop, '{}', { ...env, CLAUDE_PROJECT_DIR: proj });
    vi.restoreAllMocks();
    expect(injected).toBe(true);
    const st = await readState(sd);
    expect(st).toMatchObject({ running: true, lockedBy: 'another-session' });
    expect(st.linked).toBeUndefined();
    expect(st.prevTurn?.linked).toEqual([l1]);
    expect(st.prevTurn?.startedAt).toBe(t0);
  });

  test('a failure deleting one baseline is logged; the rest are kept and the hook does not throw', async () => {
    mark(proj, [proj], { trackBash: false });
    await pending(proj, 'a.txt', 'a0\n', 'a1\n');
    await pending(proj, 'bad.txt', 'b0\n', 'b1\n');
    await pending(proj, 'c.txt', 'c0\n', 'c1\n');
    const bad = baselinePath(sdOf(proj), 'bad.txt');
    const realRm = fsp.rm;
    vi.spyOn(fsp, 'rm').mockImplementation(async (p, o) => {
      if (path.resolve(String(p)) === path.resolve(bad)) throw Object.assign(new Error('EIO: simulated'), { code: 'EIO' });
      return realRm(p, o);
    });
    await expect(runHook(ups, '{}', { ...env, CLAUDE_PROJECT_DIR: proj })).resolves.toBeUndefined();
    vi.restoreAllMocks();
    expect(hasBaseline(proj, 'a.txt')).toBe(false);
    expect(hasBaseline(proj, 'c.txt')).toBe(false);
    expect(hasBaseline(proj, 'bad.txt')).toBe(true);
    const log = hookLog(proj);
    expect(log).toContain('cannot delete baseline of bad.txt');
    expect(log).toContain('auto-kept 2 pending file(s) from the previous prompt; 1 could not be kept');
    expect((await readState(sdOf(proj))).running).toBe(true);
  });
});

describe('keepPendingBaselines', () => {
  test('skips unreadable and mis-named baselines and stops at the deadline', async () => {
    const sd = sdOf(proj);
    await pending(proj, 'a.txt', '0', '1');
    writeFileSync(join(sd, 'baselines', 'garbage.json'), '{not json');
    writeFileSync(join(sd, 'baselines', 'x.json.tmp'), '{}');
    const r = await keepPendingBaselines(sd);
    expect(r).toEqual({ kept: 1, failed: 0, skipped: 1 });
    expect(existsSync(join(sd, 'baselines', 'garbage.json'))).toBe(true);
    await pending(proj, 'b.txt', '0', '1');
    const late = await keepPendingBaselines(sd, { deadline: Date.now() - 1 });
    expect(late.kept).toBe(0);
    expect(hasBaseline(proj, 'b.txt')).toBe(true);
  });
  test('missing baselines dir is fine', async () => {
    expect(await keepPendingBaselines(join(home, 'nope'))).toEqual({ kept: 0, failed: 0, skipped: 0 });
  });
});

describe('prevTurn state', () => {
  test('unlock keeps prevTurn; a new turn drops it; malformed is ignored', async () => {
    const sd = sdOf(proj);
    const prevTurn = { linked: ['/x'], startedAt: 1, endedAt: 2 };
    await writeState(sd, { running: false, prevTurn });
    await writeState(sd, { running: false });
    expect((await readState(sd)).prevTurn).toEqual(prevTurn);
    await writeState(sd, { running: true, turnStartedAt: 5 });
    expect((await readState(sd)).prevTurn).toBeUndefined();
    writeFileSync(join(sd, 'state.json'), JSON.stringify({ running: false, updatedAt: 'x', prevTurn: { linked: 'nope' } }));
    expect(await readState(sd)).toEqual({ running: false, updatedAt: 'x' });
  });
  test('linkedKeepWindows uses prevTurn only (stale links get no window); starts widen carried folders', () => {
    const w = linkedKeepWindows({ running: false, updatedAt: '', turnStartedAt: 50, linked: ['/b'], prevTurn: { linked: ['/a', '/c'], startedAt: 10, endedAt: 20, starts: { '/c': 5 } } });
    expect(w.get('/a')).toEqual({ from: 10, to: 20, own: 10 });
    expect(w.get('/c')).toEqual({ from: 5, to: 20, own: 10 });
    expect(w.has('/b')).toBe(false);
  });
  test('carry and prevTurn.starts survive unlock and round-trip; a new turn without carry drops it', async () => {
    const sd = sdOf(proj);
    await writeState(sd, { running: false, carry: { linked: ['/x'], startedAt: 7 }, prevTurn: { linked: ['/y'], startedAt: 1, endedAt: 2, starts: { '/y': 0.5 } } });
    await writeState(sd, { running: false });
    const st = await readState(sd);
    expect(st.carry).toEqual({ linked: ['/x'], startedAt: 7 });
    expect(st.prevTurn?.starts).toEqual({ '/y': 0.5 });
    await writeState(sd, { running: true, turnStartedAt: 9 });
    expect((await readState(sd)).carry).toBeUndefined();
  });
});
