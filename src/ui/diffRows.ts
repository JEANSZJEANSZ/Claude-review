import { splitLinesKeepEnds } from '../core/text';
import type { Hunk } from '../shared/types';

/** One displayed row of a file's diff in the review page. Line numbers are 1-based. */
export type DiffRow =
  | { kind: 'ctx'; oldNo: number; newNo: number; text: string }
  | { kind: 'del'; oldNo: number; text: string }
  | { kind: 'add'; newNo: number; text: string }
  | { kind: 'gap'; count: number }
  | { kind: 'more'; count: number }
  | { kind: 'end'; hunkId: string };

export interface DiffOptions {
  /** Unchanged lines shown around each change. */
  context?: number;
  /** Most changed lines (removed + added) shown for one change before the rest is folded. */
  maxChangedLines?: number;
}

const stripEol = (s: string): string => s.replace(/\r?\n$|\r$/, '');

/**
 * Rows for a unified view of `hunks` over `baseText`: context lines around each change, folded gaps between,
 * removed then added lines, and an `end` row after each change (where its Undo / Keep controls go).
 * Hunks must be the ones computed from `baseText` (as the store does); they are applied in base order.
 */
export function buildDiffRows(baseText: string, hunks: readonly Hunk[], opts: DiffOptions = {}): DiffRow[] {
  const context = opts.context ?? 3;
  const maxChanged = opts.maxChangedLines ?? 400;
  const base = splitLinesKeepEnds(baseText);
  const sorted = [...hunks].sort((a, b) => a.baseStart - b.baseStart);
  const rows: DiffRow[] = [];
  let bi = 0; // next base line index
  let ci = 0; // next current line index

  const ctx = (from: number, to: number, curFrom: number) => {
    for (let i = from; i < to; i++) rows.push({ kind: 'ctx', oldNo: i + 1, newNo: curFrom + (i - from) + 1, text: stripEol(base[i]) });
  };

  /** Unchanged base lines [from, to): show the edges next to changes, fold the middle. */
  const unchanged = (from: number, to: number, curFrom: number, first: boolean, last: boolean) => {
    const n = to - from;
    if (n <= 0) return;
    const head = first ? 0 : Math.min(context, n);
    const tail = last ? 0 : Math.min(context, n - head);
    if (n - head - tail <= 1) {
      ctx(from, to, curFrom); // folding one line saves nothing
      return;
    }
    ctx(from, from + head, curFrom);
    rows.push({ kind: 'gap', count: n - head - tail });
    ctx(to - tail, to, curFrom + (n - tail));
  };

  sorted.forEach((h, k) => {
    unchanged(bi, h.baseStart, ci, k === 0, false);
    let shown = 0;
    let hidden = 0;
    h.baseLines.forEach((line, i) => {
      if (shown < maxChanged) rows.push({ kind: 'del', oldNo: h.baseStart + i + 1, text: stripEol(line) }), shown++;
      else hidden++;
    });
    h.curLines.forEach((line, i) => {
      if (shown < maxChanged) rows.push({ kind: 'add', newNo: h.curStart + i + 1, text: stripEol(line) }), shown++;
      else hidden++;
    });
    if (hidden > 0) rows.push({ kind: 'more', count: hidden });
    rows.push({ kind: 'end', hunkId: h.id });
    bi = h.baseStart + h.baseLines.length;
    ci = h.curStart + h.curLines.length;
  });
  if (sorted.length > 0) unchanged(bi, base.length, ci, false, true);
  return rows;
}

/** Rows for a whole deleted file: every baseline line removed, no per-change controls. */
export function deletedFileRows(baseText: string, maxLines = 400): DiffRow[] {
  const base = splitLinesKeepEnds(baseText);
  const rows: DiffRow[] = base.slice(0, maxLines).map((line, i) => ({ kind: 'del', oldNo: i + 1, text: stripEol(line) }));
  if (base.length > maxLines) rows.push({ kind: 'more', count: base.length - maxLines });
  return rows;
}

/** The current text a set of hunks describes: `baseText` with every hunk's base lines replaced by its current lines. */
export function currentFromHunks(baseText: string, hunks: readonly Hunk[]): string {
  const base = splitLinesKeepEnds(baseText);
  const out: string[] = [];
  let bi = 0;
  for (const h of [...hunks].sort((a, b) => a.baseStart - b.baseStart)) {
    out.push(...base.slice(bi, h.baseStart), ...h.curLines);
    bi = h.baseStart + h.baseLines.length;
  }
  out.push(...base.slice(bi));
  return out.join('');
}

/**
 * The part of both texts that the page needs colors for: up to the last line shown. The start stays, because a comment or
 * string can begin far above. Only removed lines take their colors from the base; '' when a side needs none.
 */
export function shownTexts(rows: readonly DiffRow[], base: string, cur: string): { base: string; cur: string } {
  let oldNo = 0;
  let newNo = 0;
  for (const r of rows) {
    if (r.kind === 'del') oldNo = Math.max(oldNo, r.oldNo);
    else if (r.kind === 'ctx' || r.kind === 'add') newNo = Math.max(newNo, r.newNo);
  }
  const upTo = (text: string, n: number) => (n === 0 ? '' : splitLinesKeepEnds(text).slice(0, n).join(''));
  return { base: upTo(base, oldNo), cur: upTo(cur, newNo) };
}
