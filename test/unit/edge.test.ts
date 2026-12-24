import { promises as fsp, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path, { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { captureBaseline } from '../../src/hook/capture';
import { writeState } from '../../src/hook/state';
import { baselinePath, storageDirFor } from '../../src/shared/paths';
import { decodeTextBuffer, encodeText } from '../../src/core/text';
import { nodeFileIO } from '../../src/store/io';
import { ReviewStore } from '../../src/store/store';

let proj: string;
let home: string;
let env: NodeJS.ProcessEnv;
let storageDir: string;
let logs: string[];
let store: ReviewStore;

beforeEach(async () => {
  proj = await fsp.mkdtemp(join(os.tmpdir(), 'cr-edge-proj-'));
  home = await fsp.mkdtemp(join(os.tmpdir(), 'cr-edge-home-'));
  env = { ...process.env, CLAUDE_REVIEW_HOME: home };
  storageDir = storageDirFor(proj, env);
  logs = [];
  store = new ReviewStore({ projectDir: proj, storageDir, io: nodeFileIO, log: (m) => logs.push(m) });
});

afterEach(async () => {
  for (const d of [proj, home]) await fsp.rm(d, { recursive: true, force: true });
});

function write(rel: string, data: string | Buffer): void {
  const p = join(proj, rel);
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, data);
}
const capture = (rel: string) => captureBaseline(proj, join(proj, rel), env);
const file = (rel: string) => store.files.find((f) => f.relPath === rel);

describe('edge cases (store level)', () => {
  test('user deletes pending file', async () => {
    write('a.txt', 'one\ntwo\n');
    await capture('a.txt');
    write('a.txt', 'one\nTWO\n');
    await store.refresh();
    expect(file('a.txt')!.status).toBe('modified');

    await fsp.rm(join(proj, 'a.txt'));
    await store.refresh();
    expect(file('a.txt')!.status).toBe('deleted');

    await store.rejectFile('a.txt');
    expect(readFileSync(join(proj, 'a.txt'), 'utf8')).toBe('one\ntwo\n');
    expect(store.files).toHaveLength(0);
  });

  test('claude creates then deletes file', async () => {
    await capture('tmp.txt'); // did not exist
    write('tmp.txt', 'scratch\n');
    await store.refresh();
    expect(file('tmp.txt')!.status).toBe('added');
    await fsp.rm(join(proj, 'tmp.txt'));
    await store.refresh();
    expect(store.files).toHaveLength(0);
    expect(existsSync(baselinePath(storageDir, 'tmp.txt'))).toBe(false);
  });

  test('large file', async () => {
    const lines = Array.from({ length: 2_000_000 / 10 }, (_, i) => `line${String(i).padStart(4, '0')}\n`.padEnd(10, 'x'));
    const base = lines.join('');
    expect(base.length).toBeGreaterThanOrEqual(2_000_000);
    write('big.txt', base);
    await capture('big.txt');
    lines[100_000] = 'CHANGED\n';
    write('big.txt', lines.join(''));
    const t0 = Date.now();
    await store.refresh();
    const ms = Date.now() - t0;
    const f = file('big.txt')!;
    expect(f).toBeTruthy();
    expect(f.isBinary).toBe(false);
    expect(f.hunks).toHaveLength(1);
    expect(ms).toBeLessThan(process.env.CI ? 5000 : 3000); // a busy PC can take over a second
  });

  test('large file, single 2 MB line', async () => {
    write('one.txt', 'a'.repeat(2_000_000) + '\n');
    await capture('one.txt');
    write('one.txt', 'b'.repeat(2_000_000) + '\n');
    const t0 = Date.now();
    await store.refresh();
    const ms = Date.now() - t0;
    const f = file('one.txt')!;
    expect(f).toBeTruthy();
    expect(f.hunks).toHaveLength(1);
    expect(ms).toBeLessThan(process.env.CI ? 5000 : 3000); // a busy PC can take over a second
  });

  test('non-utf8 file', async () => {
    write('latin.txt', Buffer.from('caf\xe9\n', 'latin1'));
    await capture('latin.txt');
    write('latin.txt', Buffer.from('caf\xe9 au lait\n', 'latin1'));
    await store.refresh();
    const f = file('latin.txt')!;
    expect(f.isBinary).toBe(true);
    expect(f.hunks).toEqual([]);
    await expect(store.acceptHunk('latin.txt', 'x')).rejects.toThrow();
    await store.rejectFile('latin.txt');
    expect(readFileSync(join(proj, 'latin.txt'))).toEqual(Buffer.from('caf\xe9\n', 'latin1'));
  });

  test('path with spaces and unicode', async () => {
    const rel = 'src/my file ü.ts';
    write(rel, 'let a = 1;\n');
    await capture(rel);
    write(rel, 'let a = 2;\n');
    await store.refresh();
    expect(file(rel)).toBeTruthy();
    expect(file(rel)!.hunks).toHaveLength(1);
    await store.rejectFile(rel);
    expect(readFileSync(join(proj, rel), 'utf8')).toBe('let a = 1;\n');
    expect(store.files).toHaveLength(0);
  });

  test('baseline file corrupt', async () => {
    write('good.txt', 'g\n');
    write('bad.txt', 'b\n');
    await capture('good.txt');
    await capture('bad.txt');
    write('good.txt', 'G\n');
    write('bad.txt', 'B\n');
    const bad = baselinePath(storageDir, 'bad.txt');
    const full = readFileSync(bad, 'utf8');
    writeFileSync(bad, full.slice(0, Math.floor(full.length / 2)));

    await store.refresh();
    expect(store.files.map((f) => f.relPath)).toEqual(['good.txt']);
    expect(logs.some((m) => m.includes(path.basename(bad)))).toBe(true);
    expect(existsSync(bad)).toBe(true);
  });
});

describe('refresh and op robustness', () => {
  function storeWith(io: typeof nodeFileIO): ReviewStore {
    return new ReviewStore({ projectDir: proj, storageDir, io, log: (m) => logs.push(m) });
  }

  test('refresh keeps a baseline captured by a turn that starts mid-refresh', async () => {
    write('a.txt', 'one\n');
    await capture('a.txt'); // equals current: looks resolved
    let flipped = false;
    const s = storeWith({
      ...nodeFileIO,
      async read(p, o) {
        if (!flipped) {
          flipped = true;
          await writeState(storageDir, true); // new turn starts after refresh read state
        }
        return nodeFileIO.read(p, o);
      },
    });
    await s.refresh();
    expect(existsSync(baselinePath(storageDir, 'a.txt'))).toBe(true);
  });

  test('refresh keeps a resolved baseline when state.updatedAt changed mid-refresh', async () => {
    write('a.txt', 'one\n');
    await capture('a.txt');
    await writeState(storageDir, false);
    let flipped = false;
    const s = storeWith({
      ...nodeFileIO,
      async read(p, o) {
        if (!flipped) {
          flipped = true;
          await new Promise((r) => setTimeout(r, 5));
          await writeState(storageDir, true);
          await writeState(storageDir, false); // turn started and ended
        }
        return nodeFileIO.read(p, o);
      },
    });
    await s.refresh();
    expect(existsSync(baselinePath(storageDir, 'a.txt'))).toBe(true);
  });

  test('op resolves when the post-op refresh fails', async () => {
    write('a.txt', '1\n2\n3\n4\n5\n');
    await capture('a.txt');
    write('a.txt', 'A\n2\n3\n4\nE\n');
    let wrote = false;
    const s = storeWith({
      ...nodeFileIO,
      async read(p, o) {
        if (wrote && !o?.forWrite) throw new Error('boom');
        return nodeFileIO.read(p, o);
      },
      async write(p, d) {
        await nodeFileIO.write(p, d);
        wrote = true;
      },
    });
    await s.refresh();
    await expect(s.rejectHunk('a.txt', s.files[0].hunks[0].id)).resolves.toBeUndefined();
    expect(readFileSync(join(proj, 'a.txt'), 'utf8')).toBe('1\n2\n3\n4\nE\n');
    expect(logs.some((l) => l.includes('boom'))).toBe(true);
  });
});

describe('UTF-16 files with BOM', () => {
  const enc = (text: string, kind: 'le' | 'be'): Buffer => encodeText(text, kind === 'le' ? 'utf16le' : 'utf16be');

  test.each(['le', 'be'] as const)('%s: reject hunk round-trips byte-exact (CRLF)', async (kind) => {
    write('u.txt', enc('1\r\n2\r\n3\r\n4\r\n', kind));
    await capture('u.txt');
    write('u.txt', enc('X\r\n2\r\n3\r\nY\r\n', kind));
    await store.refresh();
    const f = file('u.txt')!;
    expect(f.isBinary).toBe(false);
    expect(f.hunks).toHaveLength(2);
    expect(f.hunks[0].curLines.join('')).toBe('X\r\n');
    await store.rejectHunk('u.txt', f.hunks[0].id);
    expect(readFileSync(join(proj, 'u.txt'))).toEqual(enc('1\r\n2\r\n3\r\nY\r\n', kind));
    expect(file('u.txt')!.hunks).toHaveLength(1);
  });

  test.each(['le', 'be'] as const)('%s: accept hunk then reject file restores accepted state', async (kind) => {
    write('u.txt', enc('1\n2\n3\n4\n', kind));
    await capture('u.txt');
    write('u.txt', enc('X\n2\n3\nY\n', kind));
    await store.refresh();
    await store.acceptHunk('u.txt', file('u.txt')!.hunks[0].id);
    await store.rejectFile('u.txt');
    expect(readFileSync(join(proj, 'u.txt'))).toEqual(enc('X\n2\n3\n4\n', kind));
    expect(store.files).toHaveLength(0);
  });

  test('added UTF-16 file: reject every hunk removes it', async () => {
    await capture('n.txt');
    write('n.txt', enc('a\nb\n', 'le'));
    await store.refresh();
    expect(file('n.txt')!.status).toBe('added');
    for (const h of file('n.txt')!.hunks) await store.rejectHunk('n.txt', h.id);
    expect(existsSync(join(proj, 'n.txt'))).toBe(false);
  });

  test('changing encoding is not diffed as text', async () => {
    write('u.txt', enc('1\n', 'le'));
    await capture('u.txt');
    write('u.txt', '1\n');
    await store.refresh();
    expect(file('u.txt')!.isBinary).toBe(true);
  });

  test('utf8 baseline turned into UTF-16 is not diffed as text', async () => {
    write('u.txt', 'one');
    await capture('u.txt');
    write('u.txt', enc('one', 'le'));
    await store.refresh();
    expect(file('u.txt')!.isBinary).toBe(true);
  });

  test('odd-length body after BOM stays binary', () => {
    expect(decodeTextBuffer(Buffer.from([0xff, 0xfe, 0x41]))).toBeUndefined();
  });
});
