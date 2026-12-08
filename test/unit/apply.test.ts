import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { applyAccept, applyReject, StaleHunkError } from '../../src/core/apply';
import { computeHunks } from '../../src/core/diff';

const base = 'a\r\nb\r\nc\r\nd\r\n';
const cur = 'a\r\nB\r\nc\r\nD\r\n';

describe('apply', () => {
  test('accept one hunk leaves the other pending', () => {
    const [h1] = computeHunks(base, cur);
    const nb = applyAccept(base, h1);
    expect(nb).toBe('a\r\nB\r\nc\r\nd\r\n');
    expect(computeHunks(nb, cur)).toHaveLength(1);
  });
  test('reject one hunk restores those lines byte-exact', () => {
    const [, h2] = computeHunks(base, cur);
    expect(applyReject(cur, h2)).toBe('a\r\nB\r\nc\r\nd\r\n');
  });
  test('accepting every hunk (re-computed each time) makes baseline === current', () => {
    let b = base;
    let hs;
    while ((hs = computeHunks(b, cur)).length) b = applyAccept(b, hs[0]);
    expect(b).toBe(cur);
  });
  test('rejecting every hunk (re-computed each time) restores baseline', () => {
    let c = cur;
    let hs;
    while ((hs = computeHunks(base, c)).length) c = applyReject(c, hs[0]);
    expect(c).toBe(base);
  });
  test('no-final-newline file round-trips', () => {
    const [h] = computeHunks('x', 'x\ny');
    expect(applyReject('x\ny', h)).toBe('x');
  });
  test('mixed EOL file round-trips', () => {
    const orig = readFileSync(join(__dirname, '../fixtures/mixed.txt'), 'utf8');
    const mod = orig.replace('c\r\n', 'C\r\n');
    expect(mod).not.toBe(orig);
    const hs = computeHunks(orig, mod);
    expect(hs).toHaveLength(1);
    expect(applyReject(mod, hs[0])).toBe(orig);
    expect(applyAccept(orig, hs[0])).toBe(mod);
  });
  test('stale: current changed after hunks computed', () => {
    const [h] = computeHunks('a\n', 'b\n');
    expect(() => applyReject('user typed\n', h)).toThrow(StaleHunkError);
  });
  test('stale: baseline changed after hunks computed', () => {
    const [h] = computeHunks('a\n', 'b\n');
    expect(() => applyAccept('z\n', h)).toThrow(StaleHunkError);
  });
  test('stale: out of range', () => {
    const [h] = computeHunks('a\nb\n', 'a\nB\n');
    expect(() => applyAccept('a\n', h)).toThrow(StaleHunkError);
    expect(() => applyReject('', h)).toThrow(StaleHunkError);
  });
  test('StaleHunkError keeps name and instanceof', () => {
    const e = new StaleHunkError();
    expect(e).toBeInstanceOf(StaleHunkError);
    expect(e).toBeInstanceOf(Error);
    expect(e.name).toBe('StaleHunkError');
  });
  test('inputs not mutated', () => {
    const [h] = computeHunks(base, cur);
    const snap = JSON.stringify(h);
    applyAccept(base, h);
    expect(JSON.stringify(h)).toBe(snap);
  });

  describe('empty-side hunks', () => {
    const cases: [string, string, string][] = [
      ['insertion middle', 'a\nc\n', 'a\nb\nc\n'],
      ['insertion start', 'b\nc\n', 'a\nb\nc\n'],
      ['insertion end', 'a\nb\n', 'a\nb\nc\n'],
      ['deletion middle', 'a\nb\nc\n', 'a\nc\n'],
      ['deletion start', 'a\nb\nc\n', 'b\nc\n'],
      ['deletion whole tail', 'a\nb\nc\n', 'a\n'],
      ['insertion at no-final-newline edge', 'a\nb', 'a\nb\nc'],
      ['deletion at no-final-newline edge', 'a\nb\nc', 'a\nb'],
    ];
    for (const [name, b, c] of cases) {
      test(name, () => {
        const hs = computeHunks(b, c);
        expect(hs).toHaveLength(1);
        expect(applyAccept(b, hs[0])).toBe(c);
        expect(applyReject(c, hs[0])).toBe(b);
      });
    }
  });
  test('applyReject does not mutate inputs', () => {
    const [h] = computeHunks(base, cur);
    const snap = JSON.stringify(h);
    applyReject(cur, h);
    expect(JSON.stringify(h)).toBe(snap);
  });
});
