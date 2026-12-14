import { createHash } from 'node:crypto';
import { diffArrays } from 'diff';
import type { Hunk } from '../shared/types';
import { lineKey, splitLinesKeepEnds } from './text';

function sha1(s: string): string {
  return createHash('sha1').update(s).digest('hex');
}

/**
 * Line-level hunks (0-based indexes) turning `baseline` into `current`, in position order. Lines that differ only in
 * their line ending (CRLF vs LF) count as unchanged, as in VS Code's diff: converting a file's line endings is not a change.
 */
export function computeHunks(baseline: string, current: string): Hunk[] {
  const parts = diffArrays(splitLinesKeepEnds(baseline), splitLinesKeepEnds(current), {
    comparator: (a: string, b: string) => a === b || lineKey(a) === lineKey(b),
  });
  const hunks: Hunk[] = [];
  let base = 0;
  let cur = 0;
  let run: { baseStart: number; curStart: number; baseLines: string[]; curLines: string[] } | null = null;

  const flush = (): void => {
    if (!run) return;
    const id = `${run.baseStart}:${run.curStart}:${sha1(JSON.stringify([run.baseLines, run.curLines])).slice(0, 8)}`;
    hunks.push({ id, ...run });
    run = null;
  };

  for (const part of parts) {
    if (part.added || part.removed) {
      run ??= { baseStart: base, curStart: cur, baseLines: [], curLines: [] };
      if (part.removed) {
        run.baseLines.push(...part.value);
        base += part.value.length;
      } else {
        run.curLines.push(...part.value);
        cur += part.value.length;
      }
    } else {
      flush();
      base += part.value.length;
      cur += part.value.length;
    }
  }
  flush();
  return hunks;
}
