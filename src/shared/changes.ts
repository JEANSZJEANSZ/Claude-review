// A copy names the session that made it. The other sessions that changed the same file are noted next to it, so that
// auto-keep does not delete a copy that one of them still needs. Not inside the copy: Keep, Undo and the Edit hook take no
// lock, so writing a copy again could bring back one that the user has just decided about. A note never counts as a copy.
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { retryTransient } from './retry';

/** One line of a copy's notes: a session changed the file during its turn that began at `turn`. */
export interface Change {
  id: string;
  /** `startedAt` of that turn: names it in the session's entry (TurnEntry). */
  turn: number;
  /** Epoch ms. */
  at: number;
  /** Storage dir of the folder the session runs in: its entry is in that state.json. */
  home: string;
  /** `capturedAt` of the copy. A note that was written while the copy was deleted does not count for the next one. */
  copy: string;
}

function errCode(e: unknown): string | undefined {
  return (e as NodeJS.ErrnoException | undefined)?.code;
}

/** `<storage dir>/changed-by/<file id>.jsonl` for `<storage dir>/baselines/<file id>.json`. */
export function changesPath(baselineFile: string): string {
  return path.join(path.dirname(path.dirname(baselineFile)), 'changed-by', `${path.basename(baselineFile, '.json')}.jsonl`);
}

/** The notes for the copy captured at `copy`; none when there is no file. Throws when the file cannot be read. */
export async function readChanges(baselineFile: string, copy: string): Promise<Change[]> {
  let text: string;
  try {
    text = await retryTransient(() => fsp.readFile(changesPath(baselineFile), 'utf8'));
  } catch (e) {
    if (errCode(e) === 'ENOENT') return [];
    throw e;
  }
  const out: Change[] = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    try {
      const c = JSON.parse(line) as Partial<Change> | null;
      if (c && typeof c.id === 'string' && Number.isFinite(c.turn) && Number.isFinite(c.at) && typeof c.home === 'string' && c.copy === copy) out.push(c as Change);
    } catch {
      // a torn line
    }
  }
  return out;
}

/** Who made a copy, and when. Undefined: there is none. 'unreadable': another hook is still writing it, or it is damaged. */
async function readCopy(file: string): Promise<{ capturedAt: string; sessionId?: string } | 'unreadable' | undefined> {
  for (let i = 1; ; i++) {
    try {
      const rec = JSON.parse(await retryTransient(() => fsp.readFile(file, 'utf8')));
      return typeof rec?.capturedAt === 'string' ? rec : 'unreadable';
    } catch (e) {
      if (errCode(e) === 'ENOENT') return undefined;
      if (i >= 5) return 'unreadable';
      await new Promise((r) => setTimeout(r, 20 * i));
    }
  }
}

/**
 * Note that `who` changes the file of this copy. 'known': nothing to write, the copy or a note names this turn already, so
 * there is at most one line per session, file and turn. 'gone': there is no copy (any more). Call under the lock of the
 * copy's folder, which auto-keep holds too. `ownOnly`: without the lock; the copy of another session is left ('other').
 * A session's own copy needs no lock, because only that session's prompt deletes it.
 */
export async function noteChange(baselineFile: string, who: Pick<Change, 'id' | 'turn' | 'home'>, ownOnly = false): Promise<'known' | 'noted' | 'gone' | 'other'> {
  const copy = await readCopy(baselineFile);
  if (!copy) return 'gone';
  if (copy === 'unreadable') return 'known'; // nothing to tie a note to
  const own = copy.sessionId === who.id;
  if (own && path.dirname(path.dirname(baselineFile)) === who.home && Date.parse(copy.capturedAt) >= who.turn) return 'known';
  if ((await readChanges(baselineFile, copy.capturedAt)).some((c) => c.id === who.id && c.turn === who.turn)) return 'known';
  if (ownOnly && !own) return 'other';
  const file = changesPath(baselineFile);
  const line: Change = { ...who, at: Date.now(), copy: copy.capturedAt };
  const append = () => retryTransient(() => fsp.appendFile(file, `\n${JSON.stringify(line)}\n`)); // the first newline ends a torn line
  try {
    await append();
  } catch (e) {
    if (errCode(e) !== 'ENOENT') throw e;
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await append();
  }
  return fsp.access(baselineFile).then(() => 'noted' as const, () => 'gone' as const); // Keep and Undo take no lock
}

/** The copy is gone: so are its notes. A failure does no harm, see `Change.copy`. */
export async function deleteChanges(baselineFile: string): Promise<void> {
  await fsp.unlink(changesPath(baselineFile)).catch(() => {});
}
