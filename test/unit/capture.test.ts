import { existsSync, promises as fsp, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path, { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { captureBaseline, encodeContent } from '../../src/hook/capture';
import { readState, writeState } from '../../src/hook/state';
import { baselinePath, storageDirFor } from '../../src/shared/paths';
import type { BaselineRecord } from '../../src/shared/types';

let proj: string;
let home: string;
let otherDir: string;
let env: NodeJS.ProcessEnv;

beforeEach(async () => {
  proj = await fsp.mkdtemp(join(os.tmpdir(), 'cr-proj-'));
  home = await fsp.mkdtemp(join(os.tmpdir(), 'cr-home-'));
  otherDir = await fsp.mkdtemp(join(os.tmpdir(), 'cr-other-'));
  env = { ...process.env, CLAUDE_REVIEW_HOME: home };
});

afterEach(async () => {
  for (const d of [proj, home, otherDir]) await fsp.rm(d, { recursive: true, force: true });
});

function write(dir: string, rel: string, text: string): void {
  const p = join(dir, rel);
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, text);
}
function writeBytes(dir: string, rel: string, buf: Buffer): void {
  const p = join(dir, rel);
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, buf);
}
function readBaseline(dir: string, rel: string): BaselineRecord {
  return JSON.parse(readFileSync(baselinePath(storageDirFor(dir, env), rel), 'utf8'));
}

describe('captureBaseline', () => {
  test('first capture stores original content', async () => {
    write(proj, 'a.txt', 'one\r\n');
    expect(await captureBaseline(proj, join(proj, 'a.txt'), env)).toBe('created');
    expect(readBaseline(proj, 'a.txt')).toMatchObject({ relPath: 'a.txt', existed: true, isBinary: false, encoding: 'utf8', content: 'one\r\n' });
  });
  test('second capture keeps the first baseline', async () => {
    write(proj, 'a.txt', 'v1');
    await captureBaseline(proj, join(proj, 'a.txt'), env);
    write(proj, 'a.txt', 'v2');
    expect(await captureBaseline(proj, join(proj, 'a.txt'), env)).toBe('exists');
    expect(readBaseline(proj, 'a.txt').content).toBe('v1');
  });
  test('new file records existed=false', async () => {
    await captureBaseline(proj, join(proj, 'new.ts'), env);
    expect(readBaseline(proj, 'new.ts')).toMatchObject({ existed: false, content: '' });
  });
  test('binary stored as base64', async () => {
    writeBytes(proj, 'b.bin', Buffer.from([0, 1, 2, 255]));
    await captureBaseline(proj, join(proj, 'b.bin'), env);
    expect(readBaseline(proj, 'b.bin')).toMatchObject({ isBinary: true, encoding: 'base64', content: 'AAEC/w==' });
  });
  test('outside project is ignored', async () => {
    expect(await captureBaseline(proj, join(otherDir, 'x.ts'), env)).toBe('outside');
  });
  test('relative path resolves against projectDir', async () => {
    write(proj, 'sub/r.txt', 'rel');
    expect(await captureBaseline(proj, 'sub/r.txt', env)).toBe('created');
    expect(readBaseline(proj, 'sub/r.txt')).toMatchObject({ relPath: 'sub/r.txt', content: 'rel' });
  });
  test('10 parallel captures of one file create exactly one baseline', async () => {
    write(proj, 'p.txt', 'orig');
    const r = await Promise.all(Array.from({ length: 10 }, () => captureBaseline(proj, join(proj, 'p.txt'), env)));
    expect(r.filter((x) => x === 'created')).toHaveLength(1);
  });
});

describe('encodeContent', () => {
  test('invalid utf8 is base64', () => {
    expect(encodeContent(Buffer.from([0xc3, 0x28]))).toMatchObject({ isBinary: true, encoding: 'base64' });
  });
  test('undefined means missing file', () => {
    expect(encodeContent(undefined)).toEqual({ existed: false, isBinary: false, encoding: 'utf8', content: '' });
  });
});

describe('state', () => {
  test('state round-trips and missing state reads as not running', async () => {
    const dir = join(home, 'st');
    expect((await readState(dir)).running).toBe(false);
    await writeState(dir, true);
    expect((await readState(dir)).running).toBe(true);
  });
});

describe('captureBaseline routing', () => {
  const mark = (dir: string) => {
    const sd = storageDirFor(dir, env);
    mkdirSync(sd, { recursive: true });
    writeFileSync(join(sd, 'root.json'), JSON.stringify({ projectDir: dir, owners: { [String(process.pid)]: { siblings: [dir] } } }));
  };
  test('file in another marked folder goes to that folder', async () => {
    mark(otherDir);
    write(otherDir, 'src/b.ts', 'bk');
    expect(await captureBaseline(proj, join(otherDir, 'src/b.ts'), env)).toBe('created');
    expect(readBaseline(otherDir, 'src/b.ts')).toMatchObject({ relPath: 'src/b.ts', content: 'bk' });
    expect(existsSync(baselinePath(storageDirFor(proj, env), 'src/b.ts'))).toBe(false);
  });
  test('nested folders: nearest marked root wins, even inside the session folder', async () => {
    const inner = join(proj, 'packages', 'ui');
    mark(proj);
    mark(inner);
    write(inner, 'c.ts', 'ui');
    write(proj, 'd.ts', 'top');
    expect(await captureBaseline(proj, join(inner, 'c.ts'), env)).toBe('created');
    expect(readBaseline(inner, 'c.ts').content).toBe('ui');
    expect(existsSync(baselinePath(storageDirFor(proj, env), 'packages/ui/c.ts'))).toBe(false);
    expect(await captureBaseline(proj, join(proj, 'd.ts'), env)).toBe('created');
    expect(readBaseline(proj, 'd.ts').content).toBe('top');
  });
  test('session started in the nested folder routes a parent-folder file to the parent', async () => {
    const inner = join(proj, 'packages', 'ui');
    mark(proj);
    mark(inner);
    write(proj, 'top.ts', 'top');
    expect(await captureBaseline(inner, join(proj, 'top.ts'), env)).toBe('created');
    expect(readBaseline(proj, 'top.ts').content).toBe('top');
  });
  test('dead-pid marker does not route', async () => {
    const sd = storageDirFor(otherDir, env);
    mkdirSync(sd, { recursive: true });
    writeFileSync(join(sd, 'root.json'), JSON.stringify({ projectDir: otherDir, owners: { '2147483646': { siblings: [otherDir] } } }));
    write(otherDir, 'z.ts', 'z');
    expect(await captureBaseline(proj, join(otherDir, 'z.ts'), env)).toBe('outside');
    expect(existsSync(join(sd, 'baselines'))).toBe(false);
  });
  test('file outside every marked folder stays outside and creates no storage dir', async () => {
    mark(proj);
    write(otherDir, 'x.ts', 'x');
    expect(await captureBaseline(proj, join(otherDir, 'x.ts'), env)).toBe('outside');
    expect(existsSync(storageDirFor(otherDir, env))).toBe(false);
  });
});
