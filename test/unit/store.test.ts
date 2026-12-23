import { promises as fsp, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path, { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { captureBaseline } from '../../src/hook/capture';
import { writeState } from '../../src/hook/state';
import { StaleHunkError } from '../../src/core/apply';
import { baselinePath, storageDirFor } from '../../src/shared/paths';
import type { BaselineRecord } from '../../src/shared/types';
import { nodeFileIO, type CurrentFileIO } from '../../src/store/io';
import { BatchError, ReviewLockedError, ReviewStore } from '../../src/store/store';

let proj: string;
let home: string;
let env: NodeJS.ProcessEnv;
let storageDir: string;
let store: ReviewStore;

beforeEach(async () => {
  proj = await fsp.mkdtemp(join(os.tmpdir(), 'cr-store-proj-'));
  home = await fsp.mkdtemp(join(os.tmpdir(), 'cr-store-home-'));
  env = { ...process.env, CLAUDE_REVIEW_HOME: home };
  storageDir = storageDirFor(proj, env);
  store = new ReviewStore({ projectDir: proj, storageDir, io: nodeFileIO });
});

afterEach(async () => {
  for (const d of [proj, home]) await fsp.rm(d, { recursive: true, force: true });
});

function write(dir: string, rel: string, data: string | Buffer): void {
  const p = join(dir, rel);
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, data);
}
function read(dir: string, rel: string): string {
  return readFileSync(join(dir, rel), 'utf8');
}
function readBuf(dir: string, rel: string): Buffer {
  return readFileSync(join(dir, rel));
}
function exists(dir: string, rel: string): boolean {
  return existsSync(join(dir, rel));
}
async function capture(rel: string): Promise<void> {
  await captureBaseline(proj, join(proj, rel), env);
}
function baselineExists(rel: string): boolean {
  return existsSync(baselinePath(storageDir, rel));
}
function readRecord(rel: string): BaselineRecord {
  return JSON.parse(readFileSync(baselinePath(storageDir, rel), 'utf8')) as BaselineRecord;
}
function file(rel: string) {
  return store.files.find((f) => f.relPath === rel);
}

describe('ReviewStore', () => {
  test('a file whose line endings alone changed (LF to CRLF) is not pending', async () => {
    write(proj, 'eol.txt', 'one\ntwo\n');
    await capture('eol.txt');
    write(proj, 'eol.txt', 'one\r\ntwo\r\n');
    await store.refresh();
    expect(file('eol.txt')).toBeUndefined();
  });

  test('LF to CRLF plus one edit: one hunk; Keep resolves, Undo restores the line with CRLF', async () => {
    write(proj, 'k.txt', 'a\nb\nc\n');
    await capture('k.txt');
    write(proj, 'k.txt', 'a\r\nB\r\nc\r\n');
    await store.refresh();
    expect(file('k.txt')!.hunks).toHaveLength(1);
    await store.acceptHunk('k.txt', file('k.txt')!.hunks[0].id);
    expect(file('k.txt')).toBeUndefined();
    expect(read(proj, 'k.txt')).toBe('a\r\nB\r\nc\r\n');

    write(proj, 'u.txt', 'a\nb\nc\n');
    await capture('u.txt');
    write(proj, 'u.txt', 'a\r\nB\r\nc\r\n');
    await store.refresh();
    await store.rejectHunk('u.txt', file('u.txt')!.hunks[0].id);
    expect(read(proj, 'u.txt')).toBe('a\r\nb\r\nc\r\n');
    expect(file('u.txt')).toBeUndefined();
    expect(baselineExists('u.txt')).toBe(false);
  });

  test('Undo File restores the original line endings', async () => {
    write(proj, 'f.txt', 'a\nb\n');
    await capture('f.txt');
    write(proj, 'f.txt', 'a\r\nB\r\n');
    await store.refresh();
    await store.rejectFile('f.txt');
    expect(read(proj, 'f.txt')).toBe('a\nb\n');
  });

  test('lists added, modified, deleted', async () => {
    write(proj, 'a.txt', 'one\ntwo\n');
    write(proj, 'gone.txt', 'bye\n');
    await capture('a.txt');
    await capture('new.txt');
    await capture('gone.txt');
    write(proj, 'a.txt', 'one\nTWO\n');
    write(proj, 'new.txt', 'hello\n');
    await fsp.rm(join(proj, 'gone.txt'));

    await store.refresh();
    expect(store.files.map((f) => [f.relPath, f.status])).toEqual([
      ['a.txt', 'modified'],
      ['gone.txt', 'deleted'],
      ['new.txt', 'added'],
    ]);
    expect(file('a.txt')!.absPath).toBe(join(proj, 'a.txt'));
    expect(file('gone.txt')!.hunks).toHaveLength(1);
    expect(file('gone.txt')!.hunks[0].curLines).toEqual([]);
    expect(store.baselineText('a.txt')).toBe('one\ntwo\n');
    expect(store.baselineText('nope.txt')).toBeUndefined();
  });

  test('files are sorted by relPath', async () => {
    for (const r of ['z.txt', 'b/c.txt', 'B.txt', 'a.txt']) {
      write(proj, r, 'x\n');
      await capture(r);
      write(proj, r, 'y\n');
    }
    await store.refresh();
    expect(store.files.map((f) => f.relPath)).toEqual(['B.txt', 'a.txt', 'b/c.txt', 'z.txt']);
  });

  test('accept all hunks of a file removes it from the list', async () => {
    write(proj, 'a.txt', 'a\nb\nc\nd\ne\n');
    await capture('a.txt');
    write(proj, 'a.txt', 'A\nb\nc\nd\nE\n');
    await store.refresh();
    expect(file('a.txt')!.hunks).toHaveLength(2);

    await store.acceptHunk('a.txt', file('a.txt')!.hunks[0].id);
    expect(file('a.txt')!.hunks).toHaveLength(1);
    const rec = readRecord('a.txt');
    expect(rec.content).toBe('A\nb\nc\nd\ne\n');
    expect(rec.existed).toBe(true);
    expect(rec.relPath).toBe('a.txt');
    expect(rec.version).toBe(1);

    await store.acceptHunk('a.txt', file('a.txt')!.hunks[0].id);
    expect(file('a.txt')).toBeUndefined();
    expect(baselineExists('a.txt')).toBe(false);
    expect(read(proj, 'a.txt')).toBe('A\nb\nc\nd\nE\n');
  });

  test('accepting all hunks of a deleted file resolves it', async () => {
    write(proj, 'gone.txt', 'bye\n');
    await capture('gone.txt');
    await fsp.rm(join(proj, 'gone.txt'));
    await store.refresh();
    await store.acceptHunk('gone.txt', file('gone.txt')!.hunks[0].id);
    expect(store.files).toEqual([]);
    expect(baselineExists('gone.txt')).toBe(false);
    expect(exists(proj, 'gone.txt')).toBe(false);
  });

  test('reject hunk writes file via io', async () => {
    write(proj, 'a.txt', 'a\nb\nc\nd\ne\n');
    await capture('a.txt');
    write(proj, 'a.txt', 'A\nb\nc\nd\nE\n');
    await store.refresh();

    await store.rejectHunk('a.txt', file('a.txt')!.hunks[1].id);
    expect(read(proj, 'a.txt')).toBe('A\nb\nc\nd\ne\n');
    expect(file('a.txt')!.hunks).toHaveLength(1);

    await store.rejectHunk('a.txt', file('a.txt')!.hunks[0].id);
    expect(read(proj, 'a.txt')).toBe('a\nb\nc\nd\ne\n');
    expect(file('a.txt')).toBeUndefined();
    expect(baselineExists('a.txt')).toBe(false);
  });

  test('rejectHunk on a deleted file under a removed folder restores it', async () => {
    write(proj, 'dir/sub/x.txt', 'keep me\n');
    await capture('dir/sub/x.txt');
    await fsp.rm(join(proj, 'dir'), { recursive: true });
    await store.refresh();
    expect(file('dir/sub/x.txt')!.status).toBe('deleted');

    await store.rejectHunk('dir/sub/x.txt', file('dir/sub/x.txt')!.hunks[0].id);
    expect(read(proj, 'dir/sub/x.txt')).toBe('keep me\n');
    expect(store.files).toEqual([]);
  });

  test('rejecting all hunks of an added file removes it', async () => {
    await capture('new.txt');
    write(proj, 'new.txt', 'hello\n');
    await store.refresh();
    await store.rejectHunk('new.txt', file('new.txt')!.hunks[0].id);
    expect(exists(proj, 'new.txt')).toBe(false);
    expect(store.files).toEqual([]);
    expect(baselineExists('new.txt')).toBe(false);
  });

  test('rejectFile on added file deletes it', async () => {
    await capture('new.txt');
    write(proj, 'new.txt', 'hello\nworld\n');
    await store.refresh();
    await store.rejectFile('new.txt');
    expect(exists(proj, 'new.txt')).toBe(false);
    expect(baselineExists('new.txt')).toBe(false);
    expect(store.files).toEqual([]);
  });

  test('rejectFile on deleted file restores it byte-exact', async () => {
    const original = 'line1\r\nline2\r\nno-eol';
    write(proj, 'sub/gone.txt', original);
    await capture('sub/gone.txt');
    await fsp.rm(join(proj, 'sub'), { recursive: true });
    await store.refresh();
    expect(file('sub/gone.txt')!.status).toBe('deleted');

    await store.rejectFile('sub/gone.txt');
    expect(readBuf(proj, 'sub/gone.txt').equals(Buffer.from(original, 'utf8'))).toBe(true);
    expect(baselineExists('sub/gone.txt')).toBe(false);
    expect(store.files).toEqual([]);
  });

  test('acceptFile deletes the baseline and leaves the file alone', async () => {
    write(proj, 'a.txt', 'a\n');
    await capture('a.txt');
    write(proj, 'a.txt', 'b\n');
    await store.refresh();
    await store.acceptFile('a.txt');
    expect(baselineExists('a.txt')).toBe(false);
    expect(read(proj, 'a.txt')).toBe('b\n');
    expect(store.files).toEqual([]);
  });

  test('file edited back to original by hand is auto-resolved', async () => {
    write(proj, 'a.txt', 'orig\n');
    await capture('a.txt');
    write(proj, 'a.txt', 'changed\n');
    await store.refresh();
    expect(store.files).toHaveLength(1);

    write(proj, 'a.txt', 'orig\n');
    await store.refresh();
    expect(store.files).toEqual([]);
    expect(baselineExists('a.txt')).toBe(false);
  });

  test('created-then-deleted file is auto-resolved', async () => {
    await capture('tmp.txt');
    await store.refresh();
    expect(store.files).toEqual([]);
    expect(baselineExists('tmp.txt')).toBe(false);
  });

  test('resolved baselines are kept (but hidden) while Claude is running', async () => {
    write(proj, 'a.txt', 'orig\n');
    await capture('a.txt'); // PreToolUse captured, edit not yet applied
    await writeState(storageDir, true);
    await store.refresh();
    expect(store.files).toEqual([]);
    expect(baselineExists('a.txt')).toBe(true);
  });

  test('a copy taken after the turn ended is kept (hidden) until its edit lands: a background agent goes on after Esc', async () => {
    write(proj, 'a.txt', 'orig\n');
    await writeState(storageDir, false);
    await new Promise((r) => setTimeout(r, 5));
    await capture('a.txt');
    await store.refresh();
    expect(store.files).toEqual([]);
    expect(baselineExists('a.txt')).toBe(true);
    write(proj, 'a.txt', 'agent\n');
    await store.refresh();
    expect(file('a.txt')!.status).toBe('modified');
  });

  test.each([
    ['9 minutes old, after the unlock', 20, 9, true],
    ['11 minutes old, after the unlock', 20, 11, false],
    ['6 minutes old, before the unlock', 5, 6, false],
    ['without a capture time', 20, undefined, false],
    ['with an unreadable capture time', 20, 'x', false],
    ['captured in the future', 20, -5, false],
  ])('not running, a resolved copy %s: kept is decided by its age', async (_what, unlockedMin, capturedMin, kept) => {
    const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
    write(proj, 'a.txt', 'orig\n');
    await capture('a.txt');
    const capturedAt = typeof capturedMin === 'number' ? ago(capturedMin) : capturedMin;
    writeFileSync(baselinePath(storageDir, 'a.txt'), JSON.stringify({ ...readRecord('a.txt'), capturedAt }));
    writeFileSync(join(storageDir, 'state.json'), JSON.stringify({ running: false, updatedAt: ago(unlockedMin) }));
    await store.refresh();
    expect(store.files).toEqual([]);
    expect(baselineExists('a.txt')).toBe(kept);
  });

  test('stale hunk id throws StaleHunkError and changes nothing', async () => {
    write(proj, 'a.txt', 'orig\n');
    await capture('a.txt');
    write(proj, 'a.txt', 'claude\n');
    await store.refresh();
    const id = store.files[0].hunks[0].id;
    write(proj, 'a.txt', 'user typed\n');
    await expect(store.rejectHunk('a.txt', id)).rejects.toThrow(StaleHunkError);
    expect(read(proj, 'a.txt')).toBe('user typed\n');
    await expect(store.acceptHunk('a.txt', id)).rejects.toThrow(StaleHunkError);
    expect(readRecord('a.txt').content).toBe('orig\n');
  });

  test('line inserted above a pure-deletion hunk makes its old id stale', async () => {
    write(proj, 'a.txt', 'a\nb\nc\nd\n');
    await capture('a.txt');
    write(proj, 'a.txt', 'a\nb\nd\n'); // Claude deleted 'c'
    await store.refresh();
    const hunk = file('a.txt')!.hunks[0];
    expect(hunk.curLines).toEqual([]);
    expect(hunk.baseLines).toEqual(['c\n']);

    write(proj, 'a.txt', 'a\nuser\nb\nd\n'); // user inserts a line above
    await expect(store.rejectHunk('a.txt', hunk.id)).rejects.toThrow(StaleHunkError);
    expect(read(proj, 'a.txt')).toBe('a\nuser\nb\nd\n');
    expect(readRecord('a.txt').content).toBe('a\nb\nc\nd\n');
  });

  test('locked while running', async () => {
    write(proj, 'a.txt', 'a\n');
    await capture('a.txt');
    write(proj, 'a.txt', 'b\n');
    await store.refresh();
    const id = file('a.txt')!.hunks[0].id;
    await writeState(storageDir, true);
    await expect(store.acceptAll()).rejects.toThrow(ReviewLockedError);
    await expect(store.rejectAll()).rejects.toThrow(ReviewLockedError);
    await expect(store.acceptFile('a.txt')).rejects.toThrow(ReviewLockedError);
    await expect(store.rejectFile('a.txt')).rejects.toThrow(ReviewLockedError);
    await expect(store.acceptHunk('a.txt', id)).rejects.toThrow(ReviewLockedError);
    await expect(store.rejectHunk('a.txt', id)).rejects.toThrow(ReviewLockedError);
    expect(store.running).toBe(true);
    expect(read(proj, 'a.txt')).toBe('b\n');
    expect(baselineExists('a.txt')).toBe(true);
  });

  test('binary file has no hunks but can be rejected', async () => {
    const bin = Buffer.from([0, 1, 2, 3, 255, 0, 10]);
    write(proj, 'img.bin', bin);
    await capture('img.bin');
    write(proj, 'img.bin', Buffer.from([0, 9, 9]));
    await store.refresh();
    const f = file('img.bin')!;
    expect(f.isBinary).toBe(true);
    expect(f.hunks).toEqual([]);
    expect(f.status).toBe('modified');
    expect(store.baselineText('img.bin')).toBeUndefined();

    await store.rejectFile('img.bin');
    expect(readBuf(proj, 'img.bin').equals(bin)).toBe(true);
    expect(store.files).toEqual([]);
  });

  test('text baseline with binary current is binary', async () => {
    write(proj, 'a.txt', 'text\n');
    await capture('a.txt');
    write(proj, 'a.txt', Buffer.from([0xff, 0xfe, 0x00]));
    await store.refresh();
    expect(file('a.txt')!.isBinary).toBe(true);
    expect(file('a.txt')!.hunks).toEqual([]);
    await store.rejectFile('a.txt');
    expect(read(proj, 'a.txt')).toBe('text\n');
  });

  test('accumulates: second Claude edit after partial accept shows only remaining + new hunks', async () => {
    write(proj, 'a.txt', 'a\nb\nc\n');
    await capture('a.txt');
    write(proj, 'a.txt', 'A\nb\nC\n');
    await store.refresh();
    const first = file('a.txt')!.hunks.find((h) => h.baseStart === 0)!;
    await store.acceptHunk('a.txt', first.id);

    // second Claude turn: capture is a no-op (baseline exists), then edit
    await capture('a.txt');
    write(proj, 'a.txt', 'A\nb\nC\nD\n');
    await store.refresh();
    const hunks = file('a.txt')!.hunks;
    expect(hunks.some((h) => h.baseStart === 0)).toBe(false);
    const removed = hunks.flatMap((h) => h.baseLines);
    const added = hunks.flatMap((h) => h.curLines);
    expect(removed).toEqual(['c\n']);
    expect(added).toEqual(['C\n', 'D\n']);
  });

  test('rejectAll continues past a failing file', async () => {
    for (const r of ['a.txt', 'b.txt', 'c.txt']) {
      write(proj, r, `${r} orig\n`);
      await capture(r);
      write(proj, r, `${r} new\n`);
    }
    const failing: CurrentFileIO = {
      read: nodeFileIO.read,
      remove: nodeFileIO.remove,
      async write(abs, data) {
        if (abs.endsWith('b.txt')) throw new Error('disk full');
        return nodeFileIO.write(abs, data);
      },
    };
    store = new ReviewStore({ projectDir: proj, storageDir, io: failing });
    await store.refresh();

    let err: unknown;
    try {
      await store.rejectAll();
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(AggregateError);
    expect((err as AggregateError).errors).toHaveLength(1);
    expect(read(proj, 'a.txt')).toBe('a.txt orig\n');
    expect(read(proj, 'b.txt')).toBe('b.txt new\n');
    expect(read(proj, 'c.txt')).toBe('c.txt orig\n');
    expect(store.files.map((f) => f.relPath)).toEqual(['b.txt']);
    expect(baselineExists('b.txt')).toBe(true);
  });

  test('acceptAll accepts every file', async () => {
    for (const r of ['a.txt', 'b.txt']) {
      write(proj, r, 'x\n');
      await capture(r);
      write(proj, r, 'y\n');
    }
    await store.refresh();
    await store.acceptAll();
    expect(store.files).toEqual([]);
    expect(read(proj, 'a.txt')).toBe('y\n');
  });

  test('busy from the call until the list is up to date, also when the operation fails', async () => {
    write(proj, 'a.txt', 'old\n');
    await capture('a.txt');
    write(proj, 'a.txt', 'new\n');
    await store.refresh();
    expect(store.busy).toBe(false);
    const keep = store.acceptAll();
    expect(store.busy).toBe(true);
    await keep;
    await new Promise((r) => setImmediate(r));
    expect(store.files).toHaveLength(0);
    expect(store.busy).toBe(false);
    const failing = store.acceptFile('missing.txt');
    expect(store.busy).toBe(true);
    await expect(failing).rejects.toThrow();
    await new Promise((r) => setImmediate(r));
    expect(store.busy).toBe(false);
  });

  describe('acceptAll with many files', () => {
    const N = 40;
    const rel = (i: number) => `f${String(i).padStart(2, '0')}.txt`;
    const names = () => Array.from({ length: N }, (_, i) => rel(i)).filter((r) => baselineExists(r));

    async function many(): Promise<{ s: ReviewStore; reads: string[] }> {
      for (let i = 0; i < N; i++) {
        write(proj, rel(i), 'x\n');
        await capture(rel(i));
        write(proj, rel(i), 'y\n');
      }
      const reads: string[] = [];
      const s = new ReviewStore({ projectDir: proj, storageDir, io: { ...nodeFileIO, read: (p, o) => (reads.push(p), nodeFileIO.read(p, o)) } });
      await s.refresh();
      expect(s.files).toHaveLength(N);
      reads.length = 0;
      return { s, reads };
    }

    test('does not read or compare the files again: Keep only deletes the copies', async () => {
      const { s, reads } = await many();
      await s.acceptAll();
      expect(reads).toEqual([]);
      expect(names()).toEqual([]);
      expect(s.files).toEqual([]);
    });

    test('a change the list does not show yet stays pending', async () => {
      const { s } = await many();
      write(proj, 'late.txt', 'x\n');
      await capture('late.txt');
      write(proj, 'late.txt', 'y\n');
      await s.acceptAll();
      expect(names()).toEqual([]);
      expect(s.files.map((f) => f.relPath)).toEqual(['late.txt']);
    });

    test('a turn that ran since the list was made: the list is made again first', async () => {
      const { s } = await many();
      write(proj, 'late.txt', 'x\n');
      await capture('late.txt');
      write(proj, 'late.txt', 'y\n');
      await writeState(storageDir, false);
      await s.acceptAll();
      expect(s.files).toEqual([]);
      expect(baselineExists('late.txt')).toBe(false);
    });

    test('stops when Claude starts in the middle; the rest stays pending and is named', async () => {
      const { s } = await many();
      const inner = s as unknown as { deleteBaseline(relPath: string): Promise<void> };
      const real = inner.deleteBaseline.bind(s);
      inner.deleteBaseline = async (r) => {
        await real(r);
        if (r === rel(0)) await writeState(storageDir, true);
      };
      const err: unknown = await s.acceptAll().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(BatchError);
      expect((err as BatchError).errors[0]).toBeInstanceOf(ReviewLockedError);
      const left = names();
      expect(left.length).toBeGreaterThan(0);
      expect(left.length).toBeLessThan(N);
      expect((err as BatchError).relPaths).toEqual([left[0]]);
    });

    test('a copy that cannot be deleted is named, the others are kept', async () => {
      const { s } = await many();
      const inner = s as unknown as { deleteBaseline(relPath: string): Promise<void> };
      const real = inner.deleteBaseline.bind(s);
      inner.deleteBaseline = async (r) => {
        if (r === rel(3)) throw new Error('disk error');
        await real(r);
      };
      const err: unknown = await s.acceptAll().catch((e: unknown) => e);
      expect((err as BatchError).relPaths).toEqual([rel(3)]);
      expect(s.files.map((f) => f.relPath)).toEqual([rel(3)]);
    });
  });

  test('corrupt baseline JSON is skipped, not deleted', async () => {
    write(proj, 'a.txt', 'x\n');
    await capture('a.txt');
    write(proj, 'a.txt', 'y\n');
    const bad = join(storageDir, 'baselines', 'deadbeef.json');
    writeFileSync(bad, '{"version":1,"relPa');
    await store.refresh();
    expect(store.files.map((f) => f.relPath)).toEqual(['a.txt']);
    expect(existsSync(bad)).toBe(true);
  });

  test('half-written baseline for a tracked file is not treated as resolved', async () => {
    write(proj, 'a.txt', 'x\n');
    await capture('a.txt');
    const p = baselinePath(storageDir, 'a.txt');
    writeFileSync(p, '{"version":1,'); // hook mid-write
    await store.refresh();
    expect(store.files).toEqual([]);
    expect(readFileSync(p, 'utf8')).toBe('{"version":1,');
    await expect(store.acceptFile('a.txt')).rejects.toThrow();
    expect(existsSync(p)).toBe(true);
  });

  test('accept writes baseline atomically (no leftover tmp)', async () => {
    write(proj, 'a.txt', 'a\nb\n');
    await capture('a.txt');
    write(proj, 'a.txt', 'A\nb\nC\n');
    await store.refresh();
    const before = readRecord('a.txt');
    await store.acceptHunk('a.txt', file('a.txt')!.hunks[0].id);
    const rec = readRecord('a.txt');
    expect(rec.capturedAt).toBe(before.capturedAt);
    expect(rec.isBinary).toBe(false);
    expect(rec.encoding).toBe('utf8');
    const names = await fsp.readdir(join(storageDir, 'baselines'));
    expect(names.some((n) => n.endsWith('.tmp'))).toBe(false);
  });

  test('concurrent mutating ops are serialized', async () => {
    write(proj, 'a.txt', 'a\nb\nc\nd\ne\n');
    await capture('a.txt');
    write(proj, 'a.txt', 'A\nb\nc\nd\nE\n');
    await store.refresh();
    const [h0, h1] = file('a.txt')!.hunks;
    // double-click: same hunk twice, plus another hunk, all fired at once
    const results = await Promise.allSettled([
      store.rejectHunk('a.txt', h0.id),
      store.rejectHunk('a.txt', h0.id),
      store.rejectHunk('a.txt', h1.id),
    ]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
    expect((results[1] as PromiseRejectedResult).reason).toBeInstanceOf(StaleHunkError);
    expect(read(proj, 'a.txt')).toBe('a\nb\nc\nd\ne\n');
  });

  test('onDidChange fires after refresh and dispose stops it', async () => {
    let n = 0;
    const sub = store.onDidChange(() => n++);
    await store.refresh();
    expect(n).toBe(1);
    sub.dispose();
    await store.refresh();
    expect(n).toBe(1);
  });

  test('nodeFileIO: remove is idempotent, write creates parents, read missing is undefined', async () => {
    const p = join(proj, 'x', 'y', 'z.txt');
    await nodeFileIO.remove(p);
    expect(await nodeFileIO.read(p)).toBeUndefined();
    await nodeFileIO.write(p, 'hi');
    expect((await nodeFileIO.read(p))!.toString()).toBe('hi');
    await nodeFileIO.remove(p);
    await nodeFileIO.remove(p);
    expect(existsSync(p)).toBe(false);
  });

  test('only the in-op live read asks for forWrite; refresh reads do not', async () => {
    write(proj, 'a.txt', 'one\ntwo\n');
    await capture('a.txt');
    write(proj, 'a.txt', 'one\nTWO\n');
    const calls: Array<{ op: string; forWrite: boolean }> = [];
    let phase = 'refresh';
    const spy: CurrentFileIO = {
      read: (p, opts) => {
        calls.push({ op: phase, forWrite: opts?.forWrite === true });
        return nodeFileIO.read(p, opts);
      },
      write: (p, d) => nodeFileIO.write(p, d),
      remove: (p) => nodeFileIO.remove(p),
    };
    const s = new ReviewStore({ projectDir: proj, storageDir, io: spy });
    await s.refresh();
    expect(calls.every((c) => !c.forWrite)).toBe(true);
    calls.length = 0;
    phase = 'op';
    await s.rejectHunk('a.txt', s.files[0].hunks[0].id);
    // mutate() refreshes before and after; exactly the live read in between is forWrite.
    expect(calls.filter((c) => c.forWrite)).toHaveLength(1);
    expect(calls.filter((c) => !c.forWrite).length).toBeGreaterThan(0);
    expect(read(proj, 'a.txt')).toBe('one\ntwo\n');
  });

  describe('releases the files an op read for writing', () => {
    let released: string[];
    let held: Set<string>;
    const names = () => released.map((p) => path.basename(p)).sort();
    const tracking = (over: Partial<CurrentFileIO> = {}): CurrentFileIO => ({
      ...nodeFileIO,
      read: (p, opts) => {
        if (opts?.forWrite) held.add(p);
        return nodeFileIO.read(p, opts);
      },
      release: (p) => {
        released.push(p);
        held.delete(p);
      },
      ...over,
    });
    const pending = async (...rels: string[]) => {
      for (const r of rels) {
        write(proj, r, 'one\ntwo\n');
        await capture(r);
        write(proj, r, 'one\nTWO\n');
      }
    };
    beforeEach(() => {
      released = [];
      held = new Set();
    });

    test('when it fails before writing (the change is gone)', async () => {
      await pending('a.txt');
      const s = new ReviewStore({ projectDir: proj, storageDir, io: tracking() });
      await expect(s.rejectHunk('a.txt', 'no-such-hunk')).rejects.toBeInstanceOf(StaleHunkError);
      expect(names()).toEqual(['a.txt']);
      expect(held.size).toBe(0);
    });

    test('when it writes nothing (Keep)', async () => {
      await pending('a.txt');
      const s = new ReviewStore({ projectDir: proj, storageDir, io: tracking() });
      await s.acceptFile('a.txt');
      expect(names()).toEqual(['a.txt']);
      expect(held.size).toBe(0);
    });

    test('for every file of a batch, also after a failing one, and nothing twice in the next op', async () => {
      await pending('a.txt', 'b.txt', 'c.txt');
      const io = tracking({
        async write(p, d) {
          if (p.endsWith('b.txt')) throw new Error('disk full');
          return nodeFileIO.write(p, d);
        },
      });
      const s = new ReviewStore({ projectDir: proj, storageDir, io });
      await expect(s.rejectAll()).rejects.toBeInstanceOf(AggregateError);
      expect(names()).toEqual(['a.txt', 'b.txt', 'c.txt']);
      released.length = 0;
      await s.acceptFile('b.txt');
      expect(names()).toEqual(['b.txt']);
    });

    test('only after the op has written', async () => {
      await pending('a.txt');
      const order: string[] = [];
      const io = tracking({
        async write(p, d) {
          await nodeFileIO.write(p, d);
          order.push('written');
        },
        release: () => void order.push('released'),
      });
      const s = new ReviewStore({ projectDir: proj, storageDir, io });
      await s.rejectFile('a.txt');
      expect(order).toEqual(['written', 'released']);
    });
  });
});

describe('ReviewStore keeps sessionId', () => {
  test('acceptHunk rewrites the baseline with its sessionId intact', async () => {
    write(proj, 'k.txt', 'a\nb\nc\nd\ne\nf\ng\nh\ni\nj\nk\n');
    await captureBaseline(proj, join(proj, 'k.txt'), env, 's-6');
    write(proj, 'k.txt', 'A\nb\nc\nd\ne\nf\ng\nh\ni\nj\nK\n');
    await store.refresh();
    expect(file('k.txt')!.hunks.length).toBeGreaterThan(1);
    await store.acceptHunk('k.txt', file('k.txt')!.hunks[0].id);
    expect(readRecord('k.txt').sessionId).toBe('s-6');
  });
});

describe('copies for edits made from the editor', () => {
  const ID = 'inline-edit';

  test('recordBaseline creates a copy that lasts until the edit lands, also in a folder without hooks', async () => {
    write(proj, 'a.txt', 'one\n');
    await expect(store.recordBaseline('a.txt', Buffer.from('one\n'), ID)).resolves.toBe('created');
    await store.refresh();
    expect(readRecord('a.txt')).toMatchObject({ content: 'one\n', sessionId: ID, existed: true });
    write(proj, 'a.txt', 'two\n');
    await store.refresh();
    await store.rejectFile('a.txt');
    expect(read(proj, 'a.txt')).toBe('one\n');
  });

  test('a copy of an edit that never landed goes away after a while', async () => {
    write(proj, 'a.txt', 'one\n');
    await store.recordBaseline('a.txt', Buffer.from('one\n'), ID);
    const rec = { ...readRecord('a.txt'), capturedAt: new Date(Date.now() - 3_600_000).toISOString() };
    writeFileSync(baselinePath(storageDir, 'a.txt'), JSON.stringify(rec));
    await store.refresh();
    expect(baselineExists('a.txt')).toBe(false);
  });

  test('an older copy wins, and it is no longer kept by the next prompt of its session', async () => {
    write(proj, 'a.txt', 'one\n');
    await captureBaseline(proj, join(proj, 'a.txt'), env, 'session-a');
    write(proj, 'a.txt', 'two\n');
    await expect(store.recordBaseline('a.txt', Buffer.from('two\n'), ID)).resolves.toBe('exists');
    expect(readRecord('a.txt')).toMatchObject({ content: 'one\n', sessionId: ID });
  });

  test('an older copy that cannot be read is not relied on', async () => {
    write(proj, 'a.txt', 'one\n');
    write(storageDir, path.relative(storageDir, baselinePath(storageDir, 'a.txt')), '{ broken');
    await expect(store.recordBaseline('a.txt', Buffer.from('one\n'), ID)).rejects.toThrow();
  });

  test('bytes that are not UTF-8 come back exactly', async () => {
    const bytes = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0d, 0x0a]);
    write(proj, 'a.txt', bytes);
    await store.recordBaseline('a.txt', bytes, ID);
    write(proj, 'a.txt', 'tea\r\n');
    await store.refresh();
    await store.rejectFile('a.txt');
    expect(readBuf(proj, 'a.txt').equals(bytes)).toBe(true);
  });

  test('refuses a path outside the folder', async () => {
    await expect(store.recordBaseline('../a.txt', Buffer.from('x'), ID)).rejects.toThrow(/not a file of this folder/);
  });

  test('refuses a symbolic link, also one in place of a parent folder', async () => {
    const other = await fsp.mkdtemp(join(os.tmpdir(), 'cr-store-other-'));
    try {
      write(other, 'a.txt', 'x\n');
      // A junction needs no special right on Windows; elsewhere the type is ignored.
      await fsp.symlink(other, join(proj, 'linked'), 'junction');
      await expect(store.recordBaseline('linked/a.txt', Buffer.from('x\n'), ID)).rejects.toThrow(/link/);
      expect(baselineExists('linked/a.txt')).toBe(false);
    } finally {
      await fsp.rm(other, { recursive: true, force: true });
    }
  });

  test('refused while Claude is working', async () => {
    write(proj, 'a.txt', 'one\n');
    await writeState(storageDir, true);
    await expect(store.recordBaseline('a.txt', Buffer.from('one\n'), ID)).rejects.toThrow(ReviewLockedError);
    expect(baselineExists('a.txt')).toBe(false);
  });

  test('dropBaseline removes its own unchanged copy', async () => {
    write(proj, 'a.txt', 'one\n');
    await store.recordBaseline('a.txt', Buffer.from('one\n'), ID);
    await store.dropBaseline('a.txt', ID);
    expect(baselineExists('a.txt')).toBe(false);
  });

  test('dropBaseline leaves a copy with another id, and one whose file changed', async () => {
    // A turn that has just ended: a refresh then leaves a fresh copy alone, though it equals the file.
    await writeState(storageDir, false);
    await new Promise((r) => setTimeout(r, 20));
    write(proj, 'a.txt', 'one\n');
    await store.recordBaseline('a.txt', Buffer.from('one\n'), 'session-a');
    await store.dropBaseline('a.txt', ID);
    expect(baselineExists('a.txt')).toBe(true);
    write(proj, 'b.txt', 'one\n');
    await store.recordBaseline('b.txt', Buffer.from('one\n'), ID);
    write(proj, 'b.txt', 'two\n');
    await store.dropBaseline('b.txt', ID);
    expect(baselineExists('b.txt')).toBe(true);
  });
});
