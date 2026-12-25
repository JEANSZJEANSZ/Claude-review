import { promises as fsp } from 'node:fs';
import path from 'node:path';
import type { BaselineRecord } from './types';
import { deleteChanges } from './changes';
import { fileId } from './paths';
import { isNewerRecord } from './record';
import { retryTransient } from './retry';

/**
 * Keep one file: delete its baseline, then the notes about it (changes.ts). A missing baseline is not an error. Shared by the extension's Keep (ReviewStore)
 * and the hook's auto-keep at UserPromptSubmit, so both delete baselines the same way.
 */
export async function deleteBaselineFile(file: string): Promise<void> {
  await retryTransient(() => fsp.rm(file, { force: true }));
  await deleteChanges(file);
}

/** `sessionId` of the copies made for edits from the editor (Edit with Claude): no prompt keeps them. */
export const INLINE_EDIT_SESSION = 'inline-edit';

export interface AutoKeepOptions {
  /** Keep only baselines whose capture time (epoch ms; undefined when unreadable) passes this test. Absent: keep all. */
  capturedIn?: (capturedAt: number | undefined) => boolean;
  /** Epoch ms: baselines not reached by then stay pending (logged). */
  deadline?: number;
  log?: (message: string) => void;
  /**
   * The session sending the new prompt. Set: only copies with this id are kept (if `ownCapturedIn` is set, only those
   * that pass that test); a copy with another id, or with none (made before 0.6.0), is left pending. Unset: every copy
   * follows `capturedIn` (the 0.5.0 rule).
   */
  sessionId?: string;
  /** Like `capturedIn`, but for copies carrying this session's id (used when this session has an unfinished turn). Absent: own copies are always kept. */
  ownCapturedIn?: (capturedAt: number | undefined) => boolean;
  /** Asked last, before a copy is deleted. True: a session that changed the file still needs the copy, so it stays pending. Must not throw. */
  neededBy?: (file: string, rec: Partial<BaselineRecord>) => Promise<boolean>;
}

export interface AutoKeepResult {
  /** Baselines deleted. */
  kept: number;
  /** Baselines whose deletion failed (logged, left pending). */
  failed: number;
  /** Baselines left because they were outside the capture window, still needed, unreadable, or out of time. */
  skipped: number;
}

/**
 * Keep every pending file of one storage dir (optionally only those captured in a time window): each baseline is
 * deleted exactly as Keep does. Unreadable / mid-write baselines are left alone. Never throws.
 */
export async function keepPendingBaselines(storageDir: string, opts: AutoKeepOptions = {}): Promise<AutoKeepResult> {
  const res: AutoKeepResult = { kept: 0, failed: 0, skipped: 0 };
  const log = opts.log ?? (() => undefined);
  const dir = path.join(storageDir, 'baselines');
  let names: string[];
  try {
    names = (await fsp.readdir(dir)).filter((n) => n.endsWith('.json'));
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') log(`auto-keep: cannot list ${dir}: ${(e as Error)?.message ?? String(e)}`);
    return res;
  }
  for (let i = 0; i < names.length; i++) {
    if (opts.deadline !== undefined && Date.now() > opts.deadline) {
      res.skipped += names.length - i;
      log(`auto-keep: out of time; ${names.length - i} baseline(s) in ${storageDir} left pending`);
      break;
    }
    const file = path.join(dir, names[i]);
    let rec: Partial<BaselineRecord> | undefined;
    try {
      rec = JSON.parse(await retryTransient(() => fsp.readFile(file, 'utf8')));
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') continue; // gone meanwhile
      res.skipped++; // unreadable or mid-write: not a pending file the review shows
      continue;
    }
    if (isNewerRecord(rec)) {
      res.skipped++;
      log(`auto-keep: ${names[i]} was saved by a newer version of Claude Reviewer; left as it is`);
      continue;
    }
    if (!rec || rec.version !== 1 || typeof rec.relPath !== 'string' || !rec.relPath || names[i] !== `${fileId(rec.relPath)}.json`) {
      res.skipped++;
      continue;
    }
    if (rec.sessionId === INLINE_EDIT_SESSION || (opts.sessionId && rec.sessionId !== opts.sessionId)) {
      res.skipped++; // an edit from the editor, another session's copy, or one without an id: it waits for the review
      continue;
    }
    const test = opts.sessionId ? opts.ownCapturedIn : opts.capturedIn;
    if (test) {
      const t = typeof rec.capturedAt === 'string' ? Date.parse(rec.capturedAt) : NaN;
      if (!test(Number.isFinite(t) ? t : undefined)) {
        res.skipped++;
        continue;
      }
    }
    if (await opts.neededBy?.(file, rec)) {
      res.skipped++;
      continue;
    }
    try {
      await deleteBaselineFile(file);
      res.kept++;
    } catch (e) {
      res.failed++;
      log(`auto-keep: cannot delete baseline of ${rec.relPath}: ${(e as Error)?.message ?? String(e)}`);
    }
  }
  return res;
}
