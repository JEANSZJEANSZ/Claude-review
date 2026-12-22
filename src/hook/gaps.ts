// What a snapshot left out ("gaps"). A shadow tree does not hold these files, so a path that is not in the tree but is
// listed here is not a new file: its content was never saved, and Undo must not delete it.
import crypto from 'node:crypto';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { retryTransient } from '../shared/retry';

const isWin = process.platform === 'win32';
/** With more entries only the folders are kept and the list counts as cut off. */
export const MAX_GAPS = 5000;
/** Entries of all lists together; the older lists beyond it are dropped (cut off), so the file stays quick to read. */
const MAX_TOTAL = 2 * MAX_GAPS;
/** Trees remembered per shadow repo, newest last. */
const MAX_TREES = 50;

/** Paths are relative to the work tree of the shadow repo, as git prints them; a folder ends in '/'. */
export interface Gaps {
  /** Existed, but is not in the tree. */
  left: string[];
  /** `git add` could not read it: not in the tree, or the tree has an older version. */
  unread: string[];
  /** The list is not complete. */
  capped: boolean;
}

/** shadow-gaps.json. Trees made one after another mostly have the same gaps, so each set is stored once. */
interface GapsFile {
  /** `<shadow repo folder name>/<tree sha>` -> id of a set: two repos can have the same tree. */
  trees: Map<string, string>;
  sets: Map<string, Gaps>;
  /** The file as it was read. */
  text?: string;
}

function gapsPath(storageDir: string): string {
  return path.join(storageDir, 'shadow-gaps.json');
}

export function gapsKey(gitDir: string, tree: string): string {
  return `${path.basename(gitDir)}/${tree}`;
}

function isGaps(g: unknown): g is Gaps {
  const { left, unread, capped } = (g ?? {}) as Partial<Gaps>;
  return [left, unread].every((l) => Array.isArray(l) && l.every((f) => typeof f === 'string')) && typeof capped === 'boolean';
}

/** Never throws: what is missing or damaged is not in the result. */
async function load(storageDir: string): Promise<GapsFile> {
  try {
    const text = await retryTransient(() => fsp.readFile(gapsPath(storageDir), 'utf8'));
    const j = JSON.parse(text);
    const sets = new Map(Object.entries(j.sets).filter((e): e is [string, Gaps] => isGaps(e[1])));
    const trees = new Map(Object.entries(j.trees).filter((e): e is [string, string] => typeof e[1] === 'string' && sets.has(e[1])));
    return { trees, sets, text };
  } catch {
    return { trees: new Map(), sets: new Map() };
  }
}

function union(a: Gaps | undefined, b: Gaps): Gaps {
  const left = [...new Set([...(a?.left ?? []), ...b.left])];
  const unread = [...new Set([...(a?.unread ?? []), ...b.unread])];
  if (left.length > MAX_GAPS) return { left: left.filter((f) => f.endsWith('/')).slice(0, MAX_GAPS), unread, capped: true };
  return { left, unread, capped: b.capped || a?.capped === true };
}

/**
 * Add the gaps of new snapshots (gapsKey -> gaps). Call ONLY under the folder's snapshot lock. Never throws. False: they
 * could not be stored, so nobody would know which files git could not read, and these trees must not be used.
 */
export async function saveGaps(storageDir: string, found: Map<string, Gaps>): Promise<boolean> {
  const { trees, sets, text: old } = await load(storageDir);
  for (const [key, gaps] of found) {
    const all = union(sets.get(trees.get(key) ?? ''), gaps); // an open window may still use the same tree with the older gaps
    const id = crypto.createHash('sha1').update(JSON.stringify(all)).digest('hex');
    sets.set(id, all);
    trees.delete(key); // to the end: the newest
    trees.set(key, id);
  }
  const perRepo = new Map<string, number>();
  const used = new Set<string>();
  let room = MAX_TOTAL;
  for (const [key, id] of [...trees].reverse()) {
    const repo = path.posix.dirname(key);
    const n = (perRepo.get(repo) ?? 0) + 1;
    perRepo.set(repo, n);
    if (n > MAX_TREES) trees.delete(key);
    else if (!used.has(id)) {
      used.add(id);
      const g = sets.get(id)!;
      room -= g.left.length;
      if (room < 0) sets.set(id, { left: [], unread: g.unread, capped: true });
    }
  }
  const text = JSON.stringify({ trees: Object.fromEntries(trees), sets: Object.fromEntries([...sets].filter(([id]) => used.has(id))) });
  if (text === old) return true;
  const file = gapsPath(storageDir);
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    await retryTransient(() => fsp.writeFile(tmp, text));
    await retryTransient(() => fsp.rename(tmp, file));
    return true;
  } catch {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    if (old === undefined) await fsp.rm(file, { force: true, recursive: true }).catch(() => {}); // not a file we can use: make room for the next snapshot
    return false;
  }
}

/** The gaps of one tree, for looking up paths (letter case is ignored on Windows, as for copies). */
export interface TreeGaps {
  left: (rel: string) => boolean;
  unread: (rel: string) => boolean;
  capped: boolean;
}

function matcher(list: string[]): (rel: string) => boolean {
  const fold = (p: string) => (isWin ? p.toLowerCase() : p);
  const set = new Set(list.map(fold));
  return (rel) => {
    const p = fold(rel);
    if (set.has(p)) return true;
    for (let i = p.indexOf('/'); i !== -1; i = p.indexOf('/', i + 1)) if (set.has(p.slice(0, i + 1))) return true;
    return false;
  };
}

/** Undefined when nothing is known about the tree (an older version made it, or the file is damaged). Never throws. */
export async function readGaps(storageDir: string, key: string): Promise<TreeGaps | undefined> {
  const { trees, sets } = await load(storageDir);
  const g = sets.get(trees.get(key) ?? '');
  return g && { left: matcher(g.left), unread: matcher(g.unread), capped: g.capped };
}
