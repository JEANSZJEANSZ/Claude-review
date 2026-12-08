import type { Hunk } from '../shared/types';
import { splitLinesKeepEnds } from './text';

export class StaleHunkError extends Error {
  constructor(message = 'Hunk is stale: file changed since hunks were computed') {
    super(message);
    this.name = 'StaleHunkError';
    Object.setPrototypeOf(this, StaleHunkError.prototype);
  }
}

function replaceRange(text: string, start: number, expected: string[], replacement: string[]): string {
  const lines = splitLinesKeepEnds(text);
  if (start < 0 || start + expected.length > lines.length) throw new StaleHunkError();
  for (let i = 0; i < expected.length; i++) {
    if (lines[start + i] !== expected[i]) throw new StaleHunkError();
  }
  lines.splice(start, expected.length, ...replacement);
  return lines.join('');
}

/**
 * Move baseline toward current: replace hunk.baseLines with hunk.curLines.
 * Precondition: `baseline` must be the exact text `hunk` was computed from by `computeHunks`.
 * The stale check only catches gross mismatches; callers must recompute hunks from live text
 * and apply to that same string within one operation.
 */
export function applyAccept(baseline: string, hunk: Hunk): string {
  return replaceRange(baseline, hunk.baseStart, hunk.baseLines, hunk.curLines);
}

/**
 * Move current back toward baseline: replace hunk.curLines with hunk.baseLines.
 * Precondition: `current` must be the exact text `hunk` was computed from by `computeHunks`.
 * The stale check only catches gross mismatches; callers must recompute hunks from live text
 * and apply to that same string within one operation.
 */
export function applyReject(current: string, hunk: Hunk): string {
  return replaceRange(current, hunk.curStart, hunk.curLines, hunk.baseLines);
}
