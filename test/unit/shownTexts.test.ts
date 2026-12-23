import { describe, expect, it } from 'vitest';
import { computeHunks } from '../../src/core/diff';
import { buildDiffRows, currentFromHunks, shownTexts } from '../../src/ui/diffRows';

const text = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}\n`).join('');
const shown = (base: string, cur: string) => {
  const hunks = computeHunks(base, cur);
  return shownTexts(buildDiffRows(base, hunks), base, currentFromHunks(base, hunks));
};

describe('shownTexts', () => {
  it('ends at the last line the page shows', () => {
    const base = text(100);
    expect(shown(base, base.replace('line 10\n', 'changed\n'))).toEqual({
      base: text(10),
      cur: text(13).replace('line 10\n', 'changed\n'),
    });
  });

  it('needs nothing of the base when no line was removed', () => {
    const base = text(20);
    expect(shown(base, `${base}new\n`)).toEqual({ base: '', cur: `${base}new\n` });
  });

  it('needs nothing of the current file when it was deleted', () => {
    expect(shownTexts([{ kind: 'del', oldNo: 1, text: 'line 1' }], text(1), '')).toEqual({ base: text(1), cur: '' });
  });
});
