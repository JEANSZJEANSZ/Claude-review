import { describe, expect, test } from 'vitest';
import { computeHunks } from '../../src/core/diff';
import { splitLinesKeepEnds } from '../../src/core/text';

describe('computeHunks', () => {
  test('line-ending-only differences are not changes (CRLF vs LF)', () => {
    expect(computeHunks('a\nb\nc\n', 'a\r\nb\r\nc\r\n')).toEqual([]);
    const [h, ...rest] = computeHunks('a\nb\nc\n', 'a\r\nB\r\nc\r\n');
    expect(rest).toEqual([]);
    expect(h).toMatchObject({ baseStart: 1, baseLines: ['b\n'], curStart: 1, curLines: ['B\r\n'] });
  });
  test('a missing final newline is still a change', () => {
    expect(computeHunks('a\nb\n', 'a\nb')).toHaveLength(1);
  });
  test('identical → no hunks', () => expect(computeHunks('a\nb\n', 'a\nb\n')).toEqual([]));
  test('one modified line', () => {
    const [h, ...rest] = computeHunks('a\nb\nc\n', 'a\nB\nc\n');
    expect(rest).toEqual([]);
    expect(h).toMatchObject({ baseStart: 1, baseLines: ['b\n'], curStart: 1, curLines: ['B\n'] });
  });
  test('pure insertion', () => {
    expect(computeHunks('a\nc\n', 'a\nb\nc\n')[0]).toMatchObject({ baseStart: 1, baseLines: [], curStart: 1, curLines: ['b\n'] });
  });
  test('pure deletion', () => {
    expect(computeHunks('a\nb\nc\n', 'a\nc\n')[0]).toMatchObject({ baseStart: 1, baseLines: ['b\n'], curStart: 1, curLines: [] });
  });
  test('two separate hunks', () => expect(computeHunks('1\n2\n3\n4\n5\n', 'X\n2\n3\n4\nY\n')).toHaveLength(2));
  test('new file is one all-added hunk', () => {
    expect(computeHunks('', 'a\nb')).toEqual([expect.objectContaining({ baseLines: [], curLines: ['a\n', 'b'] })]);
  });
  test('adding final newline is a hunk', () => expect(computeHunks('a', 'a\n')).toHaveLength(1));
  test('ids are stable for same input', () => {
    expect(computeHunks('a\n', 'b\n')[0].id).toBe(computeHunks('a\n', 'b\n')[0].id);
  });

  test('applying hunks last-to-first rebuilds current', () => {
    const pairs: Array<[string, string]> = [
      ['a\nb\nc\n', 'a\nB\nc\n'],
      ['1\n2\n3\n4\n5\n', 'X\n2\n3\n4\nY\n'],
      ['a\r\nb\r\nc\r\n', 'a\r\nB\r\nc\r\nd\r\n'],
      ['a\nb\nc', 'a\nb\nc\nd'],
      ['a', 'a\n'],
      ['', 'a\nb'],
      ['a\nb\n', ''],
      ['a\r\nb\n', 'a\nb\r\n'],
      ['x\ny\nx\ny\n', 'y\nx\ny\nx\n'],
    ];
    for (const [base, cur] of pairs) {
      const lines = splitLinesKeepEnds(base);
      const hunks = computeHunks(base, cur);
      for (const h of [...hunks].reverse()) lines.splice(h.baseStart, h.baseLines.length, ...h.curLines);
      // Line-ending-only differences are not hunks, so the rebuild matches current up to CRLF vs LF.
      expect(lines.join('').replace(/\r\n/g, '\n')).toBe(cur.replace(/\r\n/g, '\n'));
      // curStart must point at curLines inside current
      const curLines = splitLinesKeepEnds(cur);
      for (const h of hunks) expect(curLines.slice(h.curStart, h.curStart + h.curLines.length)).toEqual(h.curLines);
    }
  });
});
