import { chmodSync, existsSync, promises as fsp, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { captureBaseline, encodeContent } from '../../src/hook/capture';
import { writeState } from '../../src/hook/state';
import { withSnapshotLock } from '../../src/hook/shadow';
import { StaleHunkError } from '../../src/core/apply';
import { copyPath, historyDir, restoreIdOf, turnIdOf, turnPath } from '../../src/shared/history';
import { baselinePath, storageDirFor } from '../../src/shared/paths';
import { sha256 } from '../../src/shared/record';
import type { BaselineRecord, TurnRecord } from '../../src/shared/types';
import { listTurns } from '../../src/store/history';
import { nodeFileIO, type CurrentFileIO } from '../../src/store/io';
import { applyRestore, planRestore, type RestorePlan } from '../../src/store/restore';
import { ReviewStore } from '../../src/store/store';

let proj: string;
let home: string;
let env: NodeJS.ProcessEnv;
let sd: string;
let clock: number;

beforeEach(() => {
  proj = mkdtempSync(path.join(os.tmpdir(), 'cr-restore-proj-'));
  home = mkdtempSync(path.join(os.tmpdir(), 'cr-restore-home-'));
  env = { ...process.env, CLAUDE_REVIEW_HOME: home };
  sd = storageDirFor(proj, env);
  mkdirSync(sd, { recursive: true });
  clock = Date.now() - 3_600_000;
});
afterEach(() => {
  for (const d of [proj, home]) rmSync(d, { recursive: true, force: true });
});

const at = (rel: string) => path.join(proj, rel);
function put(rel: string, data: string | Buffer): void {
  mkdirSync(path.dirname(at(rel)), { recursive: true });
  writeFileSync(at(rel), data);
}
const bytesOf = (rel: string): Buffer | undefined => (existsSync(at(rel)) && statSync(at(rel)).isFile() ? readFileSync(at(rel)) : undefined);
const text = (rel: string) => bytesOf(rel)?.toString('utf8');
const hashOf = (rel: string) => {
  const b = bytesOf(rel);
  return b ? sha256(b) : null;
};
const json = (file: string, v: unknown) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(v));
};
const copyRec = (relPath: string, buf: Buffer | undefined, when: number, extra: Partial<BaselineRecord> = {}): BaselineRecord => ({
  version: 1,
  relPath,
  ...encodeContent(buf),
  capturedAt: new Date(when).toISOString(),
  ...extra,
});

/**
 * What the hook stores for one prompt: a copy of each named file, then `change` runs, then turn.json with the hashes.
 * `pending`: also leave the pending copies of the review, as the hook does.
 */
async function turn(rels: string[], change: () => void, o: { session?: string; pending?: boolean; json?: Partial<TurnRecord>; start?: number } = {}): Promise<string> {
  const startedAt = o.start ?? (clock += 1000);
  const session = o.session ?? 'S';
  const id = turnIdOf(startedAt, session);
  const files: NonNullable<TurnRecord['files']> = {};
  for (const rel of rels) {
    const before = bytesOf(rel);
    files[rel] = { before: before ? sha256(before) : null };
    json(copyPath(sd, id, rel), copyRec(rel, before, startedAt + 10));
    if (o.pending && !existsSync(baselinePath(sd, rel))) json(baselinePath(sd, rel), copyRec(rel, before, startedAt + 10, { sessionId: session }));
  }
  change();
  for (const rel of rels) files[rel].after = hashOf(rel);
  json(turnPath(sd, id), { version: 1, turnId: id, kind: 'turn', sessionId: session, startedAt, endedAt: startedAt + 500, prompt: `prompt ${startedAt}`, files, ...o.json });
  return id;
}

const opts = (io: CurrentFileIO = nodeFileIO) => ({ projectDir: proj, storageDir: sd, io });
const plan = (turnId: string, io?: CurrentFileIO) => planRestore({ ...opts(io), turnId });
const apply = (p: RestorePlan, skipEdited = false, io?: CurrentFileIO) => applyRestore(p, { ...opts(io), skipEdited });
const restore = async (turnId: string, skipEdited = false) => apply(await plan(turnId), skipEdited);
const summary = (p: RestorePlan) => p.files.map((f) => [f.relPath, f.action, f.edited]);
const pendingCopy = (rel: string) => (existsSync(baselinePath(sd, rel)) ? readFileSync(baselinePath(sd, rel), 'utf8') : undefined);
const restoreEntries = async () => (await listTurns(sd)).filter((t) => t.record.kind === 'restore');

const BIN = Buffer.from([0, 1, 2, 255, 13, 10, 0]);
const BIN2 = Buffer.from([0, 9, 9]);

async function threeTurns(o: { pending?: boolean } = {}): Promise<string> {
  put('a.txt', 'a1\r\n');
  put('del/d.txt', 'bye\n');
  put('b.bin', BIN);
  const t1 = await turn(['a.txt', 'new.txt'], () => (put('a.txt', 'a2\r\n'), put('new.txt', 'n1\n')), o);
  await turn(['del/d.txt', 'b.bin'], () => (rmSync(at('del'), { recursive: true }), put('b.bin', BIN2)), o);
  await turn(['a.txt', 'new.txt'], () => (put('a.txt', 'a3\n'), put('new.txt', 'n2\n')), o);
  return t1;
}

describe('restore', () => {
  test('three turns, then restore to before turn 1: every file has its first content', async () => {
    const t1 = await threeTurns();
    const p = await plan(t1);
    expect(summary(p)).toEqual([
      ['a.txt', 'write', false],
      ['b.bin', 'write', false],
      ['del/d.txt', 'write', false],
      ['new.txt', 'remove', false],
    ]);
    expect(p).toMatchObject({ turnId: t1, same: 0, blocked: [], incomplete: false, turns: 3, otherChats: 0 });
    const r = await apply(p);
    expect(r.skipped).toEqual([]);
    expect(r.restored.sort()).toEqual(['a.txt', 'b.bin', 'del/d.txt', 'new.txt']);
    expect(text('a.txt')).toBe('a1\r\n');
    expect(text('del/d.txt')).toBe('bye\n');
    expect(bytesOf('b.bin')).toEqual(BIN);
    expect(existsSync(at('new.txt'))).toBe(false);
    const [entry] = await restoreEntries();
    expect(entry.record).toMatchObject({ turnId: r.restoreTurnId, kind: 'restore', how: 'finished' });
    expect(entry.record.prompt).toMatch(/^prompt /);
    expect(entry.record.bytes).toBeGreaterThan(0);
    expect(entry.copies).toHaveLength(4);
  });

  test('undoing the restore brings back every file and the pending review', async () => {
    const t1 = await threeTurns({ pending: true });
    const rels = ['a.txt', 'b.bin', 'del/d.txt', 'new.txt'];
    const files = rels.map(hashOf);
    const pending = rels.map(pendingCopy);
    const r = await restore(t1);
    expect(rels.map(pendingCopy)).toEqual([undefined, undefined, undefined, undefined]);
    const p = await plan(r.restoreTurnId!);
    expect(p.files.map((f) => f.edited)).toEqual([false, false, false, false]);
    expect((await apply(p)).skipped).toEqual([]);
    expect(rels.map(hashOf)).toEqual(files);
    expect(rels.map(pendingCopy)).toEqual(pending);
  });

  test('a file the user edited between two turns is marked as edited', async () => {
    put('a.txt', '1');
    const t1 = await turn(['a.txt'], () => put('a.txt', '2'));
    put('a.txt', 'mine');
    await turn(['a.txt'], () => put('a.txt', '3'));
    expect(summary(await plan(t1))).toEqual([['a.txt', 'write', true]]);
  });

  test('a file the user edited after the last turn is marked as edited, and is left alone with skipEdited', async () => {
    put('a.txt', '1');
    put('b.txt', '1');
    const t1 = await turn(['a.txt', 'b.txt'], () => (put('a.txt', '2'), put('b.txt', '2')));
    put('a.txt', 'mine');
    const p = await plan(t1);
    expect(summary(p)).toEqual([['a.txt', 'write', true], ['b.txt', 'write', false]]);
    const r = await apply(p, true);
    expect(r.skipped).toEqual([{ relPath: 'a.txt', reason: 'edited' }]);
    expect(r.restored).toEqual(['b.txt']);
    expect(text('a.txt')).toBe('mine');
    expect(text('b.txt')).toBe('1');
    // the file left alone is not part of the undo
    put('a.txt', 'mine, later');
    expect(summary(await plan(r.restoreTurnId!))).toEqual([['b.txt', 'write', false]]);
  });

  test('a file that already is as before counts as same, and nothing is stored', async () => {
    put('a.txt', '1');
    const t1 = await turn(['a.txt'], () => put('a.txt', '2'));
    put('a.txt', '1');
    const p = await plan(t1);
    expect(p).toMatchObject({ files: [], same: 1 });
    const r = await apply(p);
    expect(r).toEqual({ restored: [], skipped: [] });
    expect(await restoreEntries()).toEqual([]);
  });

  test('an unknown turn is an error', async () => {
    await expect(plan(turnIdOf(1, 'x'))).rejects.toThrow(/no longer/);
  });

  test('a file another chat was changing at that moment is blocked', async () => {
    put('a.txt', '1');
    put('b.txt', '1');
    const start = (clock += 1000);
    await turn(['a.txt'], () => put('a.txt', '2'), { session: 'other', start, json: { endedAt: start + 5000 } });
    const t = await turn(['b.txt'], () => put('b.txt', '2'), { start: start + 1000 });
    const p = await plan(t);
    expect(p.blocked).toEqual([{ relPath: 'a.txt', reason: 'other-chat' }]);
    expect(summary(p)).toEqual([['b.txt', 'write', false]]);
    await apply(p);
    expect(text('a.txt')).toBe('2');
  });

  test('a file of another chat with a copy from that moment is restored, and the chats are counted', async () => {
    put('a.txt', '1');
    put('b.txt', '1');
    const start = (clock += 1000);
    const t = await turn(['b.txt'], () => put('b.txt', '2'), { start });
    await turn(['a.txt'], () => put('a.txt', '2'), { session: 'other', start: start + 100 });
    const p = await plan(t);
    expect(p).toMatchObject({ turns: 2, otherChats: 1, blocked: [] });
    expect(p.files).toHaveLength(2);
  });

  test('a prompt whose end was not reported is over when the same chat sends the next one', async () => {
    for (const f of ['a.txt', 'b.txt', 'c.txt']) put(f, '1');
    const noEnd = { json: { endedAt: undefined } };
    await turn(['a.txt'], () => put('a.txt', '2'), noEnd);
    await turn(['b.txt'], () => put('b.txt', '2'), { session: 'other', ...noEnd });
    await turn(['c.txt'], () => put('c.txt', '2'), { session: 'other', ...noEnd });
    const t = await turn(['a.txt'], () => put('a.txt', '3'));
    const p = await plan(t);
    // The other chat may still have been changing c.txt, but not a.txt or b.txt.
    expect(p.blocked).toEqual([{ relPath: 'c.txt', reason: 'other-chat' }]);
    expect(summary(p)).toEqual([['a.txt', 'write', false]]);
  });

  test.each([
    ['the same chat', 'S'],
    ['another chat', 'T'],
  ])('a restore can be undone when the end of a prompt was never reported and %s asked something since', async (_, session) => {
    put('a.txt', 'a1\n');
    const t1 = await turn(['a.txt', 'new.txt'], () => (put('a.txt', 'a2\n'), put('new.txt', 'n1\n')), { json: { endedAt: undefined, files: undefined } });
    await turn([], () => undefined, { session });
    const r = await restore(t1);
    expect(r.restored.sort()).toEqual(['a.txt', 'new.txt']);
    expect(existsSync(at('new.txt'))).toBe(false);
    const p = await plan(r.restoreTurnId!);
    expect(p.blocked).toEqual([]);
    expect((await apply(p)).restored.sort()).toEqual(['a.txt', 'new.txt']);
    expect([text('a.txt'), text('new.txt')]).toEqual(['a2\n', 'n1\n']);
  });

  test('restores of the same moment in two folders get the same id; a second one here gets its own', async () => {
    put('a.txt', '1');
    const t = await turn(['a.txt'], () => put('a.txt', '2'));
    const when = Date.now();
    const first = await applyRestore(await plan(t), { ...opts(), skipEdited: false, at: when });
    expect(first.restoreTurnId).toBe(restoreIdOf(when));
    const undone = await applyRestore(await plan(first.restoreTurnId!), { ...opts(), skipEdited: false, at: when });
    expect(undone.restoreTurnId).toBe(restoreIdOf(when + 1));
    expect(text('a.txt')).toBe('2');
  });

  test.skipIf(process.platform !== 'darwin')('a rename that only changes the case does not remove the file', async () => {
    put('Foo.txt', 'x');
    const t1 = await turn(['Foo.txt'], () => undefined);
    json(copyPath(sd, t1, 'foo.txt'), copyRec('foo.txt', undefined, clock + 10));
    expect((await plan(t1)).files).toEqual([]);
  });

  test('a damaged copy blocks the file; the later copy is not used', async () => {
    put('a.txt', '1');
    const t1 = await turn(['a.txt'], () => put('a.txt', '2'));
    await turn(['a.txt'], () => put('a.txt', '3'));
    writeFileSync(copyPath(sd, t1, 'a.txt'), '{"version":1,');
    const p = await plan(t1);
    expect(p.files).toEqual([]);
    expect(p.blocked).toEqual([{ relPath: 'a.txt', reason: 'unreadable' }]);
    await apply(p);
    expect(text('a.txt')).toBe('3');
  });

  test('a missing copy that turn.json names blocks the file', async () => {
    put('a.txt', '1');
    const t1 = await turn(['a.txt'], () => put('a.txt', '2'));
    await turn(['a.txt'], () => put('a.txt', '3'));
    rmSync(copyPath(sd, t1, 'a.txt'));
    expect((await plan(t1)).blocked).toEqual([{ relPath: 'a.txt', reason: 'unreadable' }]);
  });

  test('turn.json marked incomplete is reported', async () => {
    put('a.txt', '1');
    const t1 = await turn(['a.txt'], () => put('a.txt', '2'), { json: { incomplete: true } });
    expect((await plan(t1)).incomplete).toBe(true);
  });

  /** nodeFileIO with one method replaced. */
  const io = (o: Partial<CurrentFileIO>): CurrentFileIO => ({ ...nodeFileIO, ...o });

  test('a save that fails before the restore leaves every file as it was', async () => {
    const t1 = await threeTurns({ pending: true });
    const before = ['a.txt', 'b.bin', 'del/d.txt', 'new.txt'].map(hashOf);
    let reads = 0;
    const failing = io({
      read: async (p, o) => {
        if (o?.forWrite && ++reads === 3) throw Object.assign(new Error('EBUSY: locked'), { code: 'EBUSY' });
        return nodeFileIO.read(p);
      },
    });
    const p = await plan(t1);
    await expect(apply(p, false, failing)).rejects.toThrow(/nothing was changed/i);
    expect(['a.txt', 'b.bin', 'del/d.txt', 'new.txt'].map(hashOf)).toEqual(before);
    expect(readdirSync(historyDir(sd))).toHaveLength(3);
    expect(pendingCopy('a.txt')).toBeDefined();
  });

  /** An editor that holds unsaved text for the files in `dirty` (by relPath). */
  const editor = (dirty: Map<string, string>, o: Partial<CurrentFileIO> = {}) =>
    io({
      read: async (p, r) => {
        const t = dirty.get(path.relative(proj, p).replace(/\\/g, '/'));
        return t === undefined ? nodeFileIO.read(p, r) : Buffer.from(t);
      },
      hasUnsavedChanges: (p) => dirty.has(path.relative(proj, p).replace(/\\/g, '/')),
      ...o,
    });

  test('a file with unsaved changes is left alone, also when the unsaved text equals the old state', async () => {
    for (const unsaved of ['typed', '1']) {
      put('a.txt', '1');
      put('b.txt', '1');
      const t = await turn(['a.txt', 'b.txt'], () => (put('a.txt', '2'), put('b.txt', '2')));
      const open = editor(new Map([['a.txt', unsaved]]));
      const p = await plan(t, open);
      expect(p.blocked).toEqual([{ relPath: 'a.txt', reason: 'unsaved' }]);
      expect(p.same).toBe(0);
      expect((await apply(p, false, open)).restored).toEqual(['b.txt']);
      expect(text('a.txt')).toBe('2');
    }
  });

  test('a file that got unsaved changes after the question is left alone', async () => {
    put('a.txt', '1');
    const t1 = await turn(['a.txt'], () => put('a.txt', '2'));
    const dirty = new Map<string, string>();
    const p = await plan(t1, editor(dirty));
    dirty.set('a.txt', 'typed');
    expect(await apply(p, false, editor(dirty))).toEqual({ restored: [], skipped: [{ relPath: 'a.txt', reason: 'unsaved' }] });
    expect(text('a.txt')).toBe('2');
  });

  test('unsaved changes that appear before the save or before the write stop that file', async () => {
    for (const cleanChecks of [1, 2]) {
      put('a.txt', '1');
      const t = await turn(['a.txt'], () => put('a.txt', '2'));
      let checks = 0;
      // the first check is the one of the plan inside apply
      const typing = io({ hasUnsavedChanges: () => ++checks > cleanChecks });
      const r = await apply(await plan(t), false, typing);
      expect(r).toEqual({ restored: [], skipped: [{ relPath: 'a.txt', reason: 'unsaved' }] });
      expect(text('a.txt')).toBe('2');
    }
  });

  test('undoing a restore leaves a file with unsaved changes alone', async () => {
    put('a.txt', '1');
    const t1 = await turn(['a.txt'], () => put('a.txt', '2'));
    const r = await restore(t1);
    const open = editor(new Map([['a.txt', 'typed']]));
    expect((await plan(r.restoreTurnId!, open)).blocked).toEqual([{ relPath: 'a.txt', reason: 'unsaved' }]);
  });

  /** A copy that a background agent adds to a turn that is over. */
  const late = (id: string, rel: string, data: string, when: number) => json(copyPath(sd, id, rel), copyRec(rel, Buffer.from(data), when));

  test('an edit after the Stop of another chat is part of the restore', async () => {
    put('z.txt', 'z0');
    put('w.txt', 'w0');
    const b = await turn([], () => undefined, { session: 'B' });
    const a = await turn(['z.txt'], () => undefined);
    late(b, 'z.txt', 'z0', clock + 100);
    late(b, 'w.txt', 'w0', clock + 100);
    json(copyPath(sd, a, 'z.txt'), copyRec('z.txt', Buffer.from('z1'), clock + 200));
    put('z.txt', 'z2');
    put('w.txt', 'w1');
    const p = await plan(a);
    expect(p.blocked).toEqual([]);
    expect(p.files.map((f) => f.relPath)).toEqual(['w.txt', 'z.txt']);
    await apply(p);
    expect([text('z.txt'), text('w.txt')]).toEqual(['z0', 'w0']);
  });

  test('a copy that looks older than its turn still counts', async () => {
    put('a.txt', 'a0');
    const t1 = await turn(['a.txt'], () => put('a.txt', 'a1'));
    json(copyPath(sd, t1, 'a.txt'), copyRec('a.txt', Buffer.from('a0'), clock - 2000));
    expect((await plan(t1)).files).toHaveLength(1);
  });

  test('an incomplete turn of another chat that was working then is reported', async () => {
    const start = (clock += 1000);
    await turn([], () => undefined, { session: 'B', start, json: { endedAt: start + 5000, incomplete: true } });
    put('a.txt', '1');
    const t = await turn(['a.txt'], () => put('a.txt', '2'), { start: start + 1000 });
    expect((await plan(t)).incomplete).toBe(true);
  });

  test('a file another chat changed before that moment and was still working on is left alone', async () => {
    put('a.txt', 'v0');
    const start = (clock += 1000);
    await turn(['a.txt'], () => put('a.txt', 'v1'), { session: 'B', start, json: { endedAt: start + 5000 } });
    const t = await turn(['a.txt'], () => put('a.txt', 'v3'), { start: start + 1000 });
    const p = await plan(t);
    expect(p.files).toEqual([]);
    expect(p.blocked).toEqual([{ relPath: 'a.txt', reason: 'other-chat' }]);
  });

  test('an older pending copy that differs only in line endings is kept for the undo', async () => {
    put('a.txt', '1\n2\n');
    const t1 = await turn(['a.txt'], () => put('a.txt', 'changed'));
    json(baselinePath(sd, 'a.txt'), copyRec('a.txt', Buffer.from('1\r\n2\r\n'), clock - 60_000));
    const older = pendingCopy('a.txt');
    const r = await restore(t1);
    expect(pendingCopy('a.txt')).toBeUndefined();
    await restore(r.restoreTurnId!);
    expect(pendingCopy('a.txt')).toBe(older);
  });

  test('a write that is reported stale after it changed the file counts as partly restored', async () => {
    put('a.txt', '1');
    const t1 = await turn(['a.txt'], () => put('a.txt', '2'));
    const stale = io({
      write: async (p, d) => {
        await nodeFileIO.write(p, d);
        throw new StaleHunkError('typed');
      },
    });
    const r = await apply(await plan(t1), false, stale);
    expect(r.skipped).toEqual([{ relPath: 'a.txt', reason: 'failed', message: 'it may be only partly restored' }]);
    expect(r.restoreTurnId).toBeDefined();
  });

  test('the question knows how many later restores are taken back', async () => {
    put('a.txt', '1');
    put('b.txt', '1');
    const t1 = await turn(['a.txt'], () => put('a.txt', '2'));
    const first = await restore(t1);
    put('b.txt', '2');
    const t2 = await turn(['b.txt'], () => put('b.txt', '3'), { start: Date.now() + 5 });
    await apply(await plan(t2));
    expect((await plan(first.restoreTurnId!)).restores).toBe(1);
    expect((await plan(t2)).restores).toBeUndefined();
  });

  test('a file that cannot be read is left alone, the others are restored', async () => {
    put('a.txt', '1');
    put('b.txt', '1');
    const t1 = await turn(['a.txt', 'b.txt'], () => (put('a.txt', '2'), put('b.txt', '2')));
    const locked = io({
      read: async (p, o) => {
        if (p === at('a.txt')) throw Object.assign(new Error('EACCES: denied'), { code: 'EACCES' });
        return nodeFileIO.read(p, o);
      },
    });
    const p = await plan(t1, locked);
    expect(p.blocked).toEqual([{ relPath: 'a.txt', reason: 'no-access' }]);
    expect((await apply(p, false, locked)).restored).toEqual(['b.txt']);
  });

  test('a restore that changed nothing is moved out of the history before it is deleted', async () => {
    put('a.txt', '1');
    const t1 = await turn(['a.txt'], () => put('a.txt', '2'));
    const p = await plan(t1);
    const rm = vi.spyOn(fsp, 'rm').mockImplementation(async () => {
      throw new Error('stopped');
    });
    try {
      const failing = io({
        write: async () => {
          throw new Error('no');
        },
      });
      await apply(p, false, failing);
    } finally {
      rm.mockRestore();
    }
    expect(await restoreEntries()).toEqual([]);
    expect(readdirSync(historyDir(sd)).filter((n) => n.includes('restore0') && !n.startsWith('.del-'))).toEqual([]);
  });

  test('empty folders that stood in the way are back when the write fails', async () => {
    for (const half of [false, true]) {
      put('a', 'file');
      const t = await turn(['a'], () => rmSync(at('a')));
      mkdirSync(at('a/x/y'), { recursive: true });
      const failing = io({
        write: async (p) => {
          if (half) writeFileSync(p, 'fi');
          throw new Error('ENOSPC');
        },
      });
      const r = await apply(await plan(t), false, failing);
      expect(r.skipped).toMatchObject([{ relPath: 'a', reason: 'failed' }]);
      expect(existsSync(at('a/x/y'))).toBe(true);
      expect(r.restoreTurnId).toBeUndefined();
      rmSync(at('a'), { recursive: true });
    }
  });

  test('a file that changes during the restore is skipped', async () => {
    put('a.txt', '1');
    put('b.txt', '1');
    const t1 = await turn(['a.txt', 'b.txt'], () => (put('a.txt', '2'), put('b.txt', '2')));
    const changing = io({
      write: async (p, d) => {
        if (p === at('a.txt')) put('b.txt', 'typed');
        await nodeFileIO.write(p, d);
      },
    });
    const r = await apply(await plan(t1), false, changing);
    expect(r.restored).toEqual(['a.txt']);
    expect(r.skipped).toEqual([{ relPath: 'b.txt', reason: 'changed-meanwhile' }]);
    expect(text('b.txt')).toBe('typed');
  });

  test('a file that changed after the question is skipped, also when it was marked as edited', async () => {
    put('a.txt', '1');
    put('b.txt', '1');
    const t1 = await turn(['a.txt', 'b.txt'], () => (put('a.txt', '2'), put('b.txt', '2')));
    put('b.txt', 'mine');
    const p = await plan(t1);
    put('a.txt', 'later');
    put('b.txt', 'mine, more');
    const r = await apply(p);
    expect(r.restored).toEqual([]);
    expect(r.restoreTurnId).toBeUndefined();
    expect(r.skipped.map((s) => s.reason)).toEqual(['changed-meanwhile', 'changed-meanwhile']);
    expect([text('a.txt'), text('b.txt')]).toEqual(['later', 'mine, more']);
  });

  test('a content the plan did not announce is not written', async () => {
    put('a.txt', '1');
    const t1 = await turn(['a.txt'], () => put('a.txt', '2'));
    const p = await plan(t1);
    json(copyPath(sd, t1, 'a.txt'), copyRec('a.txt', Buffer.from('other'), clock + 10));
    expect((await apply(p)).skipped).toEqual([{ relPath: 'a.txt', reason: 'changed-meanwhile' }]);
    expect(text('a.txt')).toBe('2');
  });

  test('a prompt that starts during the restore stops it, and the rest is reported', async () => {
    put('a.txt', '1');
    put('b.txt', '1');
    put('c.txt', '1');
    const t1 = await turn(['a.txt', 'b.txt', 'c.txt'], () => ['a.txt', 'b.txt', 'c.txt'].forEach((f) => put(f, '2')));
    const prompting = io({
      write: async (p, d) => {
        await nodeFileIO.write(p, d);
        await writeState(sd, { running: true });
      },
    });
    const r = await apply(await plan(t1), false, prompting);
    expect(r.restored).toEqual(['a.txt']);
    expect(r.skipped).toEqual([{ relPath: 'b.txt', reason: 'running' }, { relPath: 'c.txt', reason: 'running' }]);
    expect(r.restoreTurnId).toBeDefined();
    await writeState(sd, { running: false });
    expect(summary(await plan(r.restoreTurnId!))).toEqual([['a.txt', 'write', false]]);
  });

  test('nothing is changed while Claude runs', async () => {
    put('a.txt', '1');
    const t1 = await turn(['a.txt'], () => put('a.txt', '2'));
    const p = await plan(t1);
    await writeState(sd, { running: true });
    expect((await apply(p)).skipped).toEqual([{ relPath: 'a.txt', reason: 'running' }]);
    expect(text('a.txt')).toBe('2');
  });

  test('a busy folder changes nothing', async () => {
    put('a.txt', '1');
    const t1 = await turn(['a.txt'], () => put('a.txt', '2'));
    const p = await plan(t1);
    await withSnapshotLock(sd, async () => {
      await expect(apply(p)).rejects.toThrow(/try again/i);
    });
    expect(text('a.txt')).toBe('2');
    expect(await restoreEntries()).toEqual([]);
  }, 20_000);

  test('a write that fails halfway is reported, and the undo brings the old content back', async () => {
    put('a.txt', '1');
    const t1 = await turn(['a.txt'], () => put('a.txt', '2'));
    const full = io({
      write: async (p) => {
        writeFileSync(p, '');
        throw Object.assign(new Error('ENOSPC: no space left'), { code: 'ENOSPC' });
      },
    });
    const r = await apply(await plan(t1), false, full);
    expect(r.skipped).toMatchObject([{ relPath: 'a.txt', reason: 'failed', message: expect.stringContaining('ENOSPC') }]);
    expect((await restore(r.restoreTurnId!)).restored).toEqual(['a.txt']);
    expect(text('a.txt')).toBe('2');
  });

  test('a stale write is reported as changed meanwhile', async () => {
    put('a.txt', '1');
    const t1 = await turn(['a.txt'], () => put('a.txt', '2'));
    const released: string[] = [];
    const stale = io({
      write: async () => {
        throw new StaleHunkError('changed');
      },
      release: (p) => void released.push(p),
    });
    const r = await apply(await plan(t1), false, stale);
    expect(r).toEqual({ restored: [], skipped: [{ relPath: 'a.txt', reason: 'changed-meanwhile' }] });
    expect(released).toEqual([at('a.txt')]);
    expect(await restoreEntries()).toEqual([]);
  });

  test('a file that became a folder is restored, and back', async () => {
    put('a', 'file');
    put('d/x/f', 'inside');
    const t1 = await turn(['a', 'a/sub/b', 'd/x/f', 'd'], () => {
      rmSync(at('a'));
      put('a/sub/b', 'b');
      rmSync(at('d'), { recursive: true });
      put('d', 'now a file');
    });
    const r = await restore(t1);
    expect(r.skipped).toEqual([]);
    expect([text('a'), text('d/x/f')]).toEqual(['file', 'inside']);
    expect((await restore(r.restoreTurnId!)).skipped).toEqual([]);
    expect([text('a/sub/b'), text('d')]).toEqual(['b', 'now a file']);
  });

  test('a folder that is not empty is not deleted', async () => {
    put('a', 'file');
    const t1 = await turn(['a'], () => rmSync(at('a')));
    put('a/mine.txt', 'mine');
    const r = await restore(t1);
    expect(r.skipped).toMatchObject([{ relPath: 'a', reason: 'failed' }]);
    expect(r.restoreTurnId).toBeUndefined();
    expect(text('a/mine.txt')).toBe('mine');
  });

  test('a relPath that leads outside the project is never written', async () => {
    const outside = mkdtempSync(path.join(os.tmpdir(), 'cr-restore-out-'));
    try {
      writeFileSync(path.join(outside, 'f.txt'), 'outside');
      symlinkSync(outside, at('link'), process.platform === 'win32' ? 'junction' : 'dir');
      const start = (clock += 1000);
      const id = turnIdOf(start, 'S');
      const bad = [`../${path.basename(outside)}/f.txt`, path.join(outside, 'f.txt').replace(/\\/g, '/'), 'link/f.txt'];
      bad.push('nul\0.txt');
      if (process.platform === 'win32') bad.push('x.txt:stream', 'dot./f.txt', 'COM\u00b9', 'sub/lpt\u00b2.txt');
      for (const rel of bad) json(copyPath(sd, id, rel), copyRec(rel, Buffer.from('overwritten'), start + 10));
      json(turnPath(sd, id), { version: 1, turnId: id, kind: 'turn', startedAt: start, endedAt: start + 500, prompt: 'p' });
      const p = await plan(id);
      expect(p.files).toEqual([]);
      expect(p.blocked).toHaveLength(bad.length);
      // also when a plan claims them
      const forced = { ...p, files: bad.map((relPath) => ({ relPath, action: 'write' as const, edited: false, from: null, to: sha256('overwritten') })) };
      await apply(forced);
      expect(readFileSync(path.join(outside, 'f.txt'), 'utf8')).toBe('outside');
    } finally {
      rmSync(at('link'), { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test('an older pending copy stays pending after the restore', async () => {
    put('a.txt', '1');
    await turn(['a.txt'], () => put('a.txt', '2'), { pending: true });
    const t2 = await turn(['a.txt'], () => put('a.txt', '3'), { pending: true });
    const older = pendingCopy('a.txt');
    await restore(t2);
    expect(text('a.txt')).toBe('2');
    expect(pendingCopy('a.txt')).toBe(older);
  });

  test('an older pending copy with the restored content is kept for the undo', async () => {
    put('a.txt', '1');
    const t1 = await turn(['a.txt'], () => put('a.txt', '2'));
    json(baselinePath(sd, 'a.txt'), copyRec('a.txt', Buffer.from('1'), clock - 60_000));
    const older = pendingCopy('a.txt');
    const r = await restore(t1);
    expect(pendingCopy('a.txt')).toBeUndefined();
    await restore(r.restoreTurnId!);
    expect(pendingCopy('a.txt')).toBe(older);
  });

  test('through the store: the review is empty after the restore and back after the undo', async () => {
    put('a.txt', '1\n');
    await captureBaseline(proj, at('a.txt'), env);
    const start = Date.now() - 1000;
    const id = turnIdOf(start, 'S');
    json(copyPath(sd, id, 'a.txt'), copyRec('a.txt', Buffer.from('1\n'), start + 10));
    put('a.txt', '2\n');
    json(turnPath(sd, id), { version: 1, turnId: id, kind: 'turn', startedAt: start, endedAt: start + 1, prompt: 'p', files: { 'a.txt': { before: sha256('1\n'), after: sha256('2\n') } } });
    const store = new ReviewStore({ projectDir: proj, storageDir: sd, io: nodeFileIO });
    await store.refresh();
    expect(store.files).toHaveLength(1);
    const r = await store.restore(await store.previewRestore(id), { skipEdited: false });
    expect(store.files).toHaveLength(0);
    await store.restore(await store.previewRestore(r.restoreTurnId!), { skipEdited: false });
    expect(store.files.map((f) => f.relPath)).toEqual(['a.txt']);
  });

  test('a pending file that became a folder does not break the review', async () => {
    put('a', 'file');
    await captureBaseline(proj, at('a'), env);
    rmSync(at('a'));
    put('a/b', 'b');
    const store = new ReviewStore({ projectDir: proj, storageDir: sd, io: nodeFileIO });
    await store.refresh();
    expect(store.files.map((f) => [f.relPath, f.status])).toEqual([['a', 'deleted']]);
  });

  test('Undo All brings back a file that Claude replaced by a folder; a folder with other files stays', async () => {
    put('a', 'file');
    await captureBaseline(proj, at('a'), env);
    await captureBaseline(proj, at('a/b'), env);
    rmSync(at('a'));
    put('a/b', 'made by Claude');
    put('a/mine.txt', 'mine');
    const store = new ReviewStore({ projectDir: proj, storageDir: sd, io: nodeFileIO });
    await store.refresh();
    expect(store.files).toHaveLength(2);
    await expect(store.rejectAll()).rejects.toMatchObject({ errors: [expect.objectContaining({ message: expect.stringContaining('A folder with files in it is in the way') })] });
    expect(text('a/mine.txt')).toBe('mine');
    rmSync(at('a/mine.txt'));
    await store.rejectAll();
    expect(text('a')).toBe('file');
    expect(store.files).toEqual([]);
  });

  test.skipIf(process.platform === 'win32')('Undo of a deleted script keeps the executable bit', async () => {
    put('run.sh', '#!/bin/sh\n');
    chmodSync(at('run.sh'), 0o755);
    json(baselinePath(sd, 'run.sh'), copyRec('run.sh', bytesOf('run.sh'), clock, { mode: 0o755 }));
    rmSync(at('run.sh'));
    await new ReviewStore({ projectDir: proj, storageDir: sd, io: nodeFileIO }).rejectFile('run.sh');
    expect(statSync(at('run.sh')).mode & 0o777).toBe(0o755);
  });

  test('Undo passes the mode of the copy to the write', async () => {
    json(baselinePath(sd, 'run.sh'), copyRec('run.sh', Buffer.from('x'), clock, { mode: 0o755 }));
    const modes: (number | undefined)[] = [];
    const spy = io({ write: async (p, d, o) => (modes.push(o?.mode), nodeFileIO.write(p, d, o)) });
    await new ReviewStore({ projectDir: proj, storageDir: sd, io: spy }).rejectFile('run.sh');
    expect(modes).toEqual([0o755]);
  });
});
