import { describe, expect, it } from 'vitest';
import { computeHunks } from '../../src/core/diff';
import { buildDiffRows, deletedFileRows, type DiffRow } from '../../src/ui/diffRows';

const lines = (n: number, prefix = 'l') => Array.from({ length: n }, (_, i) => `${prefix}${i + 1}\n`).join('');
const kinds = (rows: DiffRow[]) => rows.map((r) => r.kind).join(' ');

describe('buildDiffRows', () => {
  it('shows context around one change and folds the rest', () => {
    const base = lines(20);
    const cur = base.replace('l10\n', 'X\n');
    const rows = buildDiffRows(base, computeHunks(base, cur));
    expect(kinds(rows)).toBe('gap ctx ctx ctx del add end ctx ctx ctx gap');
    expect(rows[0]).toEqual({ kind: 'gap', count: 6 });
    expect(rows[1]).toEqual({ kind: 'ctx', oldNo: 7, newNo: 7, text: 'l7' });
    expect(rows[4]).toEqual({ kind: 'del', oldNo: 10, text: 'l10' });
    expect(rows[5]).toEqual({ kind: 'add', newNo: 10, text: 'X' });
    expect(rows[10]).toEqual({ kind: 'gap', count: 7 });
  });

  it('keeps line numbers aligned after an insertion and shows close changes without a gap', () => {
    const base = lines(10);
    const cur = base.replace('l2\n', 'l2\nNEW\n').replace('l6\n', 'SIX\n');
    const rows = buildDiffRows(base, computeHunks(base, cur));
    expect(rows.filter((r) => r.kind === 'end')).toHaveLength(2);
    expect(rows.some((r) => r.kind === 'gap' && rows.indexOf(r) > 0 && rows.indexOf(r) < rows.length - 1)).toBe(false);
    const six = rows.find((r) => r.kind === 'add' && r.text === 'SIX');
    expect(six).toEqual({ kind: 'add', newNo: 7, text: 'SIX' });
    const l5 = rows.find((r) => r.kind === 'ctx' && r.text === 'l5');
    expect(l5).toEqual({ kind: 'ctx', oldNo: 5, newNo: 6, text: 'l5' });
  });

  it('does not fold a single unchanged line', () => {
    const base = lines(4);
    const cur = 'X\nl2\nl3\nl4\n';
    expect(kinds(buildDiffRows(base, computeHunks(base, cur), { context: 2 }))).toBe('del add end ctx ctx ctx');
  });

  it('added file: every line added, CRLF stripped', () => {
    const rows = buildDiffRows('', computeHunks('', 'a\r\nb\r\n'));
    expect(rows).toEqual([
      { kind: 'add', newNo: 1, text: 'a' },
      { kind: 'add', newNo: 2, text: 'b' },
      { kind: 'end', hunkId: expect.any(String) },
    ]);
  });

  it('folds very long changes behind a "more" row', () => {
    const rows = buildDiffRows('', computeHunks('', lines(10)), { maxChangedLines: 4 });
    expect(kinds(rows)).toBe('add add add add more end');
    expect(rows[4]).toEqual({ kind: 'more', count: 6 });
  });
});

describe('deletedFileRows', () => {
  it('lists every baseline line as removed, capped', () => {
    expect(deletedFileRows('a\nb\nc\n', 2)).toEqual([
      { kind: 'del', oldNo: 1, text: 'a' },
      { kind: 'del', oldNo: 2, text: 'b' },
      { kind: 'more', count: 1 },
    ]);
  });
});
