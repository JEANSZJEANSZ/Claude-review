/**
 * Pure-Node admin of the per-project storage folders under the storage root (no `vscode` import).
 * Only a direct child of the root whose name is 16 hex characters is a project folder; everything else
 * (`commit-msg/`, stray files, links) is never listed and never deleted.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import { constants, existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { findProgram } from '../commitMsg/which';
import { readState } from '../hook/state';
import { lockWanted, withSnapshotLock } from '../hook/shadow';
import { liveRoot, readRootMarker, storageRoot } from '../shared/paths';
import { retryTransient } from '../shared/retry';
import { historySize, holdsNewerData, listTurns, type HistorySize } from './history';

export const STORAGE_ID_RE = /^[0-9a-f]{16}$/;
export const MSG_RUNNING = 'Claude is running in this folder; try again when it stops.';

export interface StorageEntry {
  id: string;
  dir: string;
  projectDir?: string;
  sizeBytes: number;
  lastUsedAt: number;
  pending: number;
  history: HistorySize;
  /** The history folder is there but cannot be listed: `history` is then all zero and says nothing. */
  historyUnreadable?: true;
  missing: boolean;
  open: boolean;
  running: boolean;
}

/** File names of the before-copies (`baselines/*.json`) in a storage folder; undefined when they cannot be listed, which never means "none". */
function copiesIn(storageDir: string): string[] | undefined {
  try {
    return readdirSync(path.join(storageDir, 'baselines')).filter((f) => f.endsWith('.json'));
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? [] : undefined;
  }
}

/** Number of before-copies (`baselines/*.json`) in a storage folder. */
export function pendingCount(storageDir: string): number {
  return copiesIn(storageDir)?.length ?? 0;
}

function mtimeOf(p: string): number | undefined {
  try {
    return statSync(p).mtimeMs;
  } catch {
    return undefined;
  }
}

/**
 * Epoch ms of the last use: the newer of `last-used.json` `{at}` (if valid) and the mtime of `state.json`. A stale `at`
 * never hides a newer state. With neither, the folder mtime. If nothing can be read at all, now: an unknown age must
 * never look old enough to prune.
 */
export function lastUsed(storageDir: string): number {
  let at: number | undefined;
  try {
    const v = JSON.parse(readFileSync(path.join(storageDir, 'last-used.json'), 'utf8'))?.at;
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) at = v;
  } catch {
    // fall through
  }
  const known = [at, mtimeOf(path.join(storageDir, 'state.json'))].filter((x): x is number => x !== undefined);
  if (known.length > 0) return Math.max(...known);
  return mtimeOf(storageDir) ?? Date.now();
}

const SIZE_BATCH = 32;

/** Bounded recursive size in bytes. Never follows links, skips errors, stops (partial result) at `deadline` (epoch ms). */
export async function dirSize(dir: string, deadline = Infinity): Promise<number> {
  let total = 0;
  const stack = [dir];
  while (stack.length > 0) {
    if (Date.now() > deadline) break;
    const cur = stack.pop() as string;
    let entries;
    try {
      entries = await fsp.readdir(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    const files: string[] = [];
    for (const e of entries) {
      const full = path.join(cur, e.name);
      if (e.isDirectory()) stack.push(full);
      else if (e.isFile()) files.push(full);
    }
    // lstat in bounded batches: a shadow.git holds tens of thousands of objects.
    for (let i = 0; i < files.length; i += SIZE_BATCH) {
      if (Date.now() > deadline) return total;
      const sizes = await Promise.all(files.slice(i, i + SIZE_BATCH).map((f) => fsp.lstat(f).then((st) => st.size, () => 0)));
      for (const n of sizes) total += n;
    }
  }
  return total;
}

function projectDirOf(dir: string): string | undefined {
  try {
    const p = JSON.parse(readFileSync(path.join(dir, 'project.json'), 'utf8'))?.projectDir;
    if (typeof p === 'string' && p) return p;
  } catch {
    // fall through
  }
  return readRootMarker(dir).projectDir;
}

/** One entry per project folder directly under the root. Never lists `commit-msg/`, files, links or non-16-hex names. */
export async function listStorage(root: string = storageRoot(), opts: { sizes?: boolean } = {}): Promise<StorageEntry[]> {
  let names;
  try {
    names = await fsp.readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: StorageEntry[] = [];
  for (const d of names) {
    if (!d.isDirectory() || d.isSymbolicLink() || !STORAGE_ID_RE.test(d.name)) continue;
    const dir = path.join(root, d.name);
    const projectDir = projectDirOf(dir);
    // One folder with a broken history must not hide the others.
    const history = await historySize(dir).catch(() => undefined);
    out.push({
      id: d.name,
      dir,
      projectDir,
      sizeBytes: opts.sizes === false ? 0 : await dirSize(dir),
      lastUsedAt: lastUsed(dir),
      pending: pendingCount(dir),
      history: history ?? { turns: 0, restores: 0, bytes: 0 },
      ...(history ? {} : { historyUnreadable: true as const }),
      missing: projectDir !== undefined && !existsSync(projectDir),
      open: liveRoot(dir) !== undefined,
      running: (await readState(dir).catch(() => undefined))?.running === true,
    });
  }
  return out;
}

export type DeleteResult = { ok: true } | { ok: false; reason: 'running' | 'locked' | 'pending' | 'history' | 'newer' | 'open' | 'not-a-storage-dir' | 'failed' };
export interface DeleteOptions {
  allowPending?: boolean;
  allowOpen?: boolean;
  /**
   * Delete whatever history there is. Without it only the entries named to `approveHistoryDelete` may go: `allowPending`
   * says nothing about history.
   */
  allowHistory?: boolean;
  /** Auto-prune only. Epoch ms: a folder still marked running, but not written or used since then, counts as crashed and not as running. */
  allowStaleRunning?: number;
  root?: string;
}

const dirKey = (dir: string): string => (process.platform === 'win32' ? path.resolve(dir).toLowerCase() : path.resolve(dir));

/**
 * The history entries the user agreed to delete, per storage folder, for the next `deleteStorage` of that folder.
 * Disable asks and deletes in different places, and a prompt that ran in between must keep its history.
 */
const approvedHistory = new Map<string, ReadonlySet<string>>();

/** `undefined` withdraws an earlier approval. */
export function approveHistoryDelete(storageDir: string, turnIds: readonly string[] | undefined): void {
  if (turnIds) approvedHistory.set(dirKey(storageDir), new Set(turnIds));
  else approvedHistory.delete(dirKey(storageDir));
}

/** Why the history in `dir` keeps the folder; undefined when all of it may go. */
async function historyRefusal(dir: string, approved: ReadonlySet<string> | undefined): Promise<'history' | 'failed' | undefined> {
  try {
    return (await listTurns(dir)).some((t) => !approved?.has(t.record.turnId)) ? 'history' : undefined;
  } catch {
    return 'failed'; // cannot be listed, so there may be some
  }
}

// waitMs 0 makes one attempt (and one more right after stealing a stale lock): a live holder means refuse at once.
const LOCK_WAIT_MS = 0;
/** Name infix of a folder renamed aside by `deleteStorage`: `<id>.deleting-<8 hex>`. Copies found in it go back. */
const ASIDE_INFIX = '.deleting-';
/** The same when the user confirmed deleting its copies: whatever is left of it may always be removed. */
const CONFIRMED_INFIX = '.deleted-';
const ASIDE_RE = /^([0-9a-f]{16})(\.deleting-|\.deleted-)[0-9a-f]{8}$/;
const isWin = process.platform === 'win32';
const same = (a: string, b: string): boolean => (isWin ? a.toLowerCase() === b.toLowerCase() : a === b);

/** True only for a real (non-link) directory named by 16 hex characters, directly under `root`, given with no `..` segment. */
async function isStorageDir(dir: string, root: string): Promise<boolean> {
  if (typeof dir !== 'string' || dir.length === 0) return false;
  if (dir.split(/[\\/]+/).includes('..')) return false;
  const abs = path.resolve(dir);
  if (!STORAGE_ID_RE.test(path.basename(abs))) return false;
  if (!same(path.resolve(path.dirname(abs)), path.resolve(root))) return false;
  try {
    const st = await fsp.lstat(abs);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return true; // missing: the caller treats it as already deleted
  }
}

/** True when the turn of a folder marked running must have crashed: state and last use both date from `cutoff` (epoch ms) or before. */
function crashedBefore(dir: string, updatedAt: string, cutoff: number): boolean {
  return Date.parse(updatedAt) <= cutoff && lastUsed(dir) <= cutoff; // an unreadable date is NaN: not crashed
}

/**
 * Move one file to a name that must be free. An existing file is never replaced: when it has the same content the move is
 * done, otherwise `from` stays. Throws, with `from` in place, when the file cannot be moved.
 */
async function moveNoReplace(from: string, to: string): Promise<void> {
  // A hard link fails if `to` exists. It is the same file, so even a write that is still going on ends up complete.
  const linked = await retryTransient(() => fsp.link(from, to)).then(() => true, () => false);
  if (!linked) {
    // The name is taken, or the file system has no hard links.
    const bytes = await fsp.readFile(from);
    JSON.parse(bytes.toString('utf8')); // throws while the file is still being written: then it stays
    await fsp.copyFile(from, to, constants.COPYFILE_EXCL).catch(() => {}); // compared next
    if (!(await fsp.readFile(to)).equals(bytes)) return;
  }
  await retryTransient(() => fsp.rm(from, { force: true }));
}

/** True while a stored file is left under `dir`, or when that cannot be told. */
async function holdsFiles(dir: string): Promise<boolean> {
  try {
    for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
      if (e.isDirectory() ? await holdsFiles(path.join(dir, e.name)) : !e.name.endsWith('.tmp')) return true;
    }
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

/** Move what `to` does not have out of `from`, folder by folder and file by file. Nothing in `to` is replaced. */
async function mergeInto(from: string, to: string): Promise<void> {
  const skip = () => {}; // whatever cannot be moved stays in `from`
  await fsp.mkdir(to, { recursive: true }).catch(skip);
  for (const e of await fsp.readdir(from, { withFileTypes: true }).catch(() => [])) {
    if (e.name.endsWith('.tmp')) continue;
    const source = path.join(from, e.name);
    const target = path.join(to, e.name);
    if (!e.isDirectory()) await moveNoReplace(source, target).catch(skip);
    else if (existsSync(target) || !(await fsp.rename(source, target).then(() => true, () => false))) await mergeInto(source, target);
  }
}

/**
 * Put a folder that was set aside back in its place: a delete found copies or history in it after the rename. Usually that is one
 * rename. When a hook has re-created `abs` meanwhile, the copies move into it one by one, and then everything else the
 * new folder does not have (project.json, state.json, config.json, shadow repos, ...); nothing in it is replaced.
 * History is merged entry by entry, because a hook may have started a new one.
 * Returns true when no copy and no history is left in `aside`, so that what remains of it may be removed. Never throws.
 */
async function putBack(aside: string, abs: string): Promise<boolean> {
  try {
    await retryTransient(async () => {
      if (existsSync(abs)) throw new Error('re-created');
      await fsp.rename(aside, abs);
    });
    return true;
  } catch {
    // fall through: move what is in it
  }
  const copies = copiesIn(aside);
  if (copies === undefined) return false;
  const skip = () => {}; // whatever cannot be moved stays in `aside`
  if (copies.length > 0) await fsp.mkdir(path.join(abs, 'baselines'), { recursive: true }).catch(skip);
  for (const f of copies) await moveNoReplace(path.join(aside, 'baselines', f), path.join(abs, 'baselines', f)).catch(skip);
  for (const e of await fsp.readdir(aside, { withFileTypes: true }).catch(() => [])) {
    if (e.name === 'baselines' || e.name === 'history' || e.name.startsWith('snapshot.lock') || e.name.endsWith('.tmp')) continue;
    const from = path.join(aside, e.name);
    const to = path.join(abs, e.name);
    if (existsSync(to)) continue;
    // A folder cannot be linked; renaming it onto one that has files in it fails.
    await (e.isDirectory() ? fsp.rename(from, to) : moveNoReplace(from, to)).catch(skip);
  }
  const history = path.join(aside, 'history');
  if (await holdsFiles(history)) await mergeInto(history, path.join(abs, 'history'));
  return copiesIn(aside)?.length === 0 && !(await holdsFiles(history));
}

/**
 * Delete one project's storage folder, or refuse. Every check is repeated inside the snapshot lock, and nothing
 * is removed before all of them pass. The removal is atomic: the folder is renamed aside (to a name that is not a
 * storage id) and only then removed, so a half-deleted folder can never look like a valid one.
 * The hook saves copies without the lock, so one can land between the check and the rename. After the rename no path
 * leads into the folder any more: the copies are counted again there, and any that turned up are put back.
 */
export async function deleteStorage(dir: string, opts: DeleteOptions = {}): Promise<DeleteResult> {
  const root = opts.root ?? storageRoot();
  if (!(await isStorageDir(dir, root))) return { ok: false, reason: 'not-a-storage-dir' };
  const abs = path.resolve(dir);
  const approved = approvedHistory.get(dirKey(abs));
  approvedHistory.delete(dirKey(abs)); // good for one attempt only
  if (!existsSync(abs)) return { ok: true }; // withSnapshotLock would create it
  let aside: string | undefined;
  const res = await withSnapshotLock<DeleteResult>(
    abs,
    async () => {
      // Re-check inside the lock: the folder may have been swapped for a link since the first check.
      try {
        const st = await fsp.lstat(abs);
        if (!st.isDirectory() || st.isSymbolicLink()) return { ok: false, reason: 'not-a-storage-dir' };
      } catch {
        return { ok: true }; // gone meanwhile
      }
      const st = await readState(abs);
      if (st.running && !(opts.allowStaleRunning !== undefined && crashedBefore(abs, st.updatedAt, opts.allowStaleRunning))) return { ok: false, reason: 'running' };
      // No permission covers this: what a newer version saved was never shown to the user who agreed.
      if (await holdsNewerData(abs)) return { ok: false, reason: 'newer' };
      if (!opts.allowPending) {
        const copies = copiesIn(abs);
        if (copies === undefined) return { ok: false, reason: 'failed' };
        if (copies.length > 0) return { ok: false, reason: 'pending' };
      }
      if (!opts.allowHistory) {
        const why = await historyRefusal(abs, approved);
        if (why) return { ok: false, reason: why };
      }
      if (liveRoot(abs) !== undefined && !opts.allowOpen) return { ok: false, reason: 'open' };
      // The second kind of name says that whatever is left of the folder may be removed. With the first one, the sweep
      // puts back what it finds.
      const suffix = crypto.randomBytes(4).toString('hex');
      const nameAs = (infix: string) => path.join(path.dirname(abs), `${path.basename(abs)}${infix}${suffix}`);
      let target = nameAs(opts.allowPending ? CONFIRMED_INFIX : ASIDE_INFIX);
      const renameAs = async (infix: string) => {
        const to = nameAs(infix);
        if (to !== target && (await fsp.rename(target, to).then(() => true, () => false))) target = to;
      };
      try {
        await retryTransient(() => fsp.rename(abs, target));
      } catch {
        return { ok: false, reason: 'failed' };
      }
      if (!opts.allowPending) {
        const late = copiesIn(target);
        if (late === undefined || late.length > 0) {
          if (await putBack(target, abs)) aside = target; // no copies in it any more
          return { ok: false, reason: late ? 'pending' : 'failed' };
        }
      }
      if (!opts.allowHistory) {
        const why = await historyRefusal(target, approved);
        if (why) {
          if (await putBack(target, abs)) aside = target;
          else await renameAs(ASIDE_INFIX); // history nobody agreed to delete is still in it
          return { ok: false, reason: why };
        }
      }
      // History that was agreed to must not come back when the removal below fails.
      if (await holdsFiles(path.join(target, 'history'))) await renameAs(CONFIRMED_INFIX);
      aside = target;
      return { ok: true };
    },
    LOCK_WAIT_MS,
  );
  // The slow removal runs after the lock is released: the lock file's own cleanup then cannot hit a lock that a hook
  // took in a re-created folder. The id folder is already gone; a failed removal only leaves an inert, non-id folder.
  if (aside) {
    const a = aside;
    await retryTransient(() => fsp.rm(a, { recursive: true, force: true })).catch(() => {});
  }
  return res ?? { ok: false, reason: 'locked' };
}

export type DisablePlan =
  | { kind: 'refuse'; reason: 'running' | 'locked' | 'unreadable' } // unreadable: the copies cannot be listed, so there may be some
  | { kind: 'delete' } // nothing pending and no history: delete without asking
  | { kind: 'ask'; pending: number; history: HistorySize };

/**
 * What Disable should do about one folder's storage. Only decides what to ask: the delete itself goes through
 * `deleteStorage`, which re-checks everything under the lock. Creates nothing (a missing folder means `delete`).
 */
export async function planDisable(storageDir: string): Promise<DisablePlan> {
  if (!existsSync(storageDir)) return { kind: 'delete' }; // withSnapshotLock would create the folder
  if ((await readState(storageDir)).running) return { kind: 'refuse', reason: 'running' };
  const got = await withSnapshotLock(storageDir, async () => true, LOCK_WAIT_MS);
  if (got === undefined) return { kind: 'refuse', reason: 'locked' };
  const copies = copiesIn(storageDir);
  if (copies === undefined) return { kind: 'refuse', reason: 'unreadable' };
  const history = await historySize(storageDir).catch(() => undefined);
  if (history === undefined) return { kind: 'refuse', reason: 'unreadable' };
  return copies.length > 0 || history.turns + history.restores > 0 ? { kind: 'ask', pending: copies.length, history } : { kind: 'delete' };
}

const DAY_MS = 86_400_000;

/** True when auto-prune has never run or last ran 24 h or more ago. */
export function pruneDue(lastRunAt: number | undefined, now: number): boolean {
  return typeof lastRunAt !== 'number' || !Number.isFinite(lastRunAt) || now - lastRunAt >= DAY_MS;
}

export interface PruneResult {
  deleted: string[];
  skipped: { dir: string; reason: string }[];
  /** Leftover `<id>.deleting-<hex>` and `<id>.deleted-<hex>` folders that were removed. */
  swept: string[];
}

/**
 * Auto-prune: delete storage folders unused for `pruneDays` days, and sweep leftovers of earlier deletes.
 * `pruneDays <= 0` turns everything off. History alone does not keep a folder. Never deletes a folder with pending copies, one that is running, locked
 * or open in a live window (all re-checked inside the lock by `deleteStorage`). `running` is never cleared when a turn
 * crashed in a project nobody opens again, so it stops counting once state and last use are both `pruneDays` old.
 * A leftover that still holds copies nobody agreed to delete is put back, or else kept.
 * A folder with no state and no baselines counts as 0 pending. Never throws; one failure does not stop the rest.
 */
export async function pruneStorage(opts: { pruneDays: number; now?: number; root?: string; log?: (m: string) => void }): Promise<PruneResult> {
  const result: PruneResult = { deleted: [], skipped: [], swept: [] };
  const log = opts.log ?? (() => {});
  if (!(opts.pruneDays > 0)) return result;
  const root = opts.root ?? storageRoot();
  const now = opts.now ?? Date.now();
  const cutoff = opts.pruneDays * DAY_MS;
  try {
    for (const e of await listStorage(root, { sizes: false })) {
      try {
        if (now - e.lastUsedAt < cutoff) continue;
        const skip = (reason: string) => {
          result.skipped.push({ dir: e.dir, reason });
          log(`prune: kept ${e.id} (${reason})`);
        };
        if (e.running && !crashedBefore(e.dir, (await readState(e.dir)).updatedAt, now - cutoff)) skip('running');
        else if (e.pending > 0) skip('pending');
        else if (e.open) skip('open');
        else {
          const r = await deleteStorage(e.dir, { root, allowHistory: true, allowStaleRunning: now - cutoff });
          if (r.ok) {
            result.deleted.push(e.dir);
            log(`prune: deleted ${e.id} (unused for ${Math.floor((now - e.lastUsedAt) / DAY_MS)} days)`);
          } else skip(r.reason);
        }
      } catch (err) {
        result.skipped.push({ dir: e.dir, reason: 'failed' });
        log(`prune: failed on ${e.id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    for (const d of await fsp.readdir(root, { withFileTypes: true }).catch(() => [])) {
      const [, id, infix] = ASIDE_RE.exec(d.name) ?? [];
      if (!id || !d.isDirectory() || d.isSymbolicLink()) continue;
      const full = path.join(root, d.name);
      try {
        const st = await fsp.lstat(full);
        if (!st.isDirectory() || st.isSymbolicLink()) continue;
        if (infix === ASIDE_INFIX && (copiesIn(full)?.length !== 0 || (await holdsFiles(path.join(full, 'history'))))) {
          if (!(await putBack(full, path.join(root, id)))) {
            result.skipped.push({ dir: full, reason: 'pending' });
            log(`prune: kept leftover ${d.name} (pending)`);
            continue;
          }
          log(`prune: put back the pending changes of leftover ${d.name}`);
          if (!existsSync(full)) continue;
        }
        await retryTransient(() => fsp.rm(full, { recursive: true, force: true }));
        result.swept.push(full);
        log(`prune: removed leftover ${d.name}`);
      } catch (err) {
        result.skipped.push({ dir: full, reason: 'failed' });
        log(`prune: could not remove leftover ${d.name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } catch (err) {
    log(`prune: error: ${err instanceof Error ? err.message : String(err)}`);
  }
  return result;
}

export interface CompactFailure {
  repo: string;
  message: string;
}
export type CompactResult =
  | { ok: true; repos: number; failed: CompactFailure[]; skipped: number; stopped?: 'running' | 'busy-state' | 'locked' }
  | { ok: false; reason: 'running' | 'locked' | 'busy-state' | 'not-a-storage-dir' | 'no-git' };

const COMPACT_REPO_TIMEOUT_MS = 60_000;
/** How often a running git gc is checked for its timeout and for a hook that waits for the lock. */
const GC_POLL_MS = 100;
/** A git that ignores SIGTERM is killed after this long (not on Windows, where the first stop is already a kill). */
const GC_KILL_MS = 2000;
/** Longest wait for a stopped git gc to be gone. By then its lock is about to be taken as stale anyway. */
const GC_GONE_MS = 50_000;
/** Budget for one whole Compact run (all folders): no new repo is started after it. */
export const COMPACT_BUDGET_MS = 120_000;
// Same layout as shadow.ts (`topTarget` / `nestedTarget`): <dir>/shadow.git and <dir>/shadow-nested/<sha1>.git.
const SHADOW_TOP = 'shadow.git';
const SHADOW_NESTED = 'shadow-nested';
/** A warm-up (shadow.ts: a detached `git add -A`, outside the lock) is over for sure once its warm.json is this old. */
const WARM_MAX_MS = 15 * 60_000;

function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.toUpperCase().startsWith('GIT_')) env[k] = v;
  return env;
}

async function isRealDir(p: string): Promise<boolean> {
  try {
    const st = await fsp.lstat(p);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * True when state.json says shadow trees may still be needed: a turn snapshot, nested snapshots or an open call window
 * (a crashed run leaves these with `running: false`). A window that began over a day ago is a leftover: no call runs that
 * long in a folder without an open turn. An unreadable or invalid state.json also counts ("can't tell").
 * A missing state.json is fine.
 */
async function stateReferencesTrees(dir: string): Promise<boolean> {
  let text: string;
  try {
    text = await fsp.readFile(path.join(dir, 'state.json'), 'utf8');
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ENOENT';
  }
  try {
    const st = JSON.parse(text);
    if (st === null || typeof st !== 'object' || Array.isArray(st)) return true;
    const nonEmptyObj = (v: unknown) => v !== undefined && v !== null && (typeof v !== 'object' || Array.isArray(v) || Object.keys(v as object).length > 0);
    const leftover = (w: unknown): boolean => {
      const at = (w as { startedAt?: unknown } | null)?.startedAt;
      return typeof at === 'number' && Date.now() - at > 86_400_000;
    };
    const calls = nonEmptyObj(st.calls) && !(typeof st.calls === 'object' && !Array.isArray(st.calls) && Object.values(st.calls).every(leftover));
    return Boolean(st.snapshot) || nonEmptyObj(st.nestedSnapshots) || calls;
  } catch {
    return true;
  }
}

/** Shadow repos of a storage folder: real directories only, each really inside the folder. */
async function shadowRepos(abs: string): Promise<{ repos: string[]; outside: string[] }> {
  const cands = [path.join(abs, SHADOW_TOP)];
  const nestedDir = path.join(abs, SHADOW_NESTED);
  if (await isRealDir(nestedDir)) {
    for (const n of await fsp.readdir(nestedDir).catch(() => [] as string[])) if (n.endsWith('.git')) cands.push(path.join(nestedDir, n));
  }
  const base = await fsp.realpath(abs).catch(() => undefined);
  const out: string[] = [];
  const outside: string[] = []; // real directories whose realpath is not inside the folder: reported, never touched
  for (const c of cands) {
    if (!(await isRealDir(c))) continue;
    const real = await fsp.realpath(c).catch(() => undefined);
    const prefix = base === undefined ? undefined : base.endsWith(path.sep) ? base : base + path.sep;
    if (real === undefined || prefix === undefined || !(isWin ? real.toLowerCase().startsWith(prefix.toLowerCase()) : real.startsWith(prefix))) {
      outside.push(c);
      continue;
    }
    out.push(c);
  }
  return { repos: out, outside };
}

const sleep = (ms: number) => new Promise<undefined>((r) => void setTimeout(r, ms, undefined).unref());

/** `gc.pid` and every `*.lock` in a shadow repo, except `index.lock`: gc never takes that one, a warm-up outside our lock may. */
async function gcLockFiles(gitDir: string): Promise<string[]> {
  const out: string[] = [];
  const stack = [gitDir];
  while (stack.length > 0) {
    const cur = stack.pop() as string;
    for (const e of await fsp.readdir(cur, { withFileTypes: true }).catch(() => [])) {
      const full = path.join(cur, e.name);
      if (e.isDirectory()) {
        if (!/^[0-9a-f]{2}$/.test(e.name)) stack.push(full); // objects/xx: loose objects only
      } else if (e.name === 'gc.pid' || (e.name.endsWith('.lock') && e.name !== 'index.lock')) out.push(full);
    }
  }
  return out;
}

/**
 * Stop git gc together with the git processes it started. `child.kill()` alone would leave a running `git prune` or
 * `git repack` behind, which goes on deleting objects while the next hook writes new ones.
 */
function stopTree(child: ChildProcess, signal: 'SIGTERM' | 'SIGKILL'): void {
  if (child.pid === undefined) return;
  if (isWin) {
    if (child.exitCode !== null) return; // the pid may already belong to another program; what is left of the tree ends by itself
    const taskkill = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
    execFile(taskkill, ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, (e) => {
      if (e) child.kill();
    });
    return;
  }
  try {
    process.kill(-child.pid, signal); // its own process group, see `detached` below
  } catch {
    child.kill(signal);
  }
}

/**
 * One `git gc --prune=now`, stopped when it takes too long or as soon as a hook waits for the folder's lock. Returns only
 * when git and everything it started are gone (or did not go within GC_GONE_MS), because the caller then gives the lock back.
 */
async function runGc(git: string, gitDir: string, abs: string): Promise<{ wanted?: true; error?: string }> {
  if (await lockWanted(abs)) return { wanted: true };
  // gc would remove the objects a warm-up has written but not yet put in the index.
  const warm = mtimeOf(path.join(gitDir, 'warm.json'));
  if (warm !== undefined && Date.now() - warm < WARM_MAX_MS) return { error: 'git is still indexing it in the background; try again in 15 minutes' };
  const before = new Set(await gcLockFiles(gitDir));
  const child = spawn(git, [`--git-dir=${gitDir}`, 'gc', '--prune=now'], { cwd: abs, env: gitEnv(), windowsHide: true, detached: !isWin, stdio: ['ignore', 'ignore', 'pipe'] });
  // `close`, not `exit`: the processes gc started share its stderr, so it only closes when the last of them has ended.
  const closed = new Promise<{ code: number | null; err?: NodeJS.ErrnoException }>((resolve) => {
    child.on('error', (err) => child.pid === undefined && resolve({ code: null, err })); // with a pid it is only a failed kill
    child.on('close', (code) => resolve({ code }));
  });
  let stderr = '';
  child.stderr?.on('data', (c: Buffer) => (stderr = (stderr + c.toString('utf8')).slice(-4000))); // no pipes when spawn found no free handle
  const until = Date.now() + COMPACT_REPO_TIMEOUT_MS;
  let end = await Promise.race([closed, sleep(GC_POLL_MS)]);
  let stopped: 'wanted' | 'timeout' | undefined;
  while (!end && !stopped) {
    if (await lockWanted(abs)) stopped = 'wanted';
    else if (Date.now() > until) stopped = 'timeout';
    else end = await Promise.race([closed, sleep(GC_POLL_MS)]);
  }
  if (stopped) {
    stopTree(child, 'SIGTERM');
    end = await Promise.race([closed, sleep(GC_KILL_MS)]);
    if (!end) {
      if (!isWin) stopTree(child, 'SIGKILL');
      end = await Promise.race([closed, sleep(GC_GONE_MS)]);
    }
    // A killed gc cannot remove its own lock files. Only those that were not there before, and only once it is gone.
    if (end) for (const f of await gcLockFiles(gitDir)) if (!before.has(f)) await retryTransient(() => fsp.rm(f, { force: true })).catch(() => {});
  }
  if (end?.code === 0) return {}; // also when it finished just before it was stopped
  if (stopped === 'wanted') return { wanted: true };
  if (stopped === 'timeout') return { error: `timed out after ${COMPACT_REPO_TIMEOUT_MS / 1000} s` };
  if (end?.err) return { error: end.err.code === 'ENOENT' ? 'git not found' : end.err.message };
  const last = stderr.trim().split(/\r?\n/).filter(Boolean).pop();
  return { error: `git gc failed (exit code ${end?.code})${last ? `: ${last}` : ''}` };
}

/**
 * Run `git gc --prune=now` on a storage folder's shadow repos only (never the project's own repo), under the snapshot
 * lock, with no shell. Refuses while Claude runs, the lock is held, or state.json still references shadow trees (gc would
 * delete them at once). Failed repos are returned in `failed`; repos not started because `deadline` passed are counted in `skipped`.
 * A hook that waits for the lock gets it: the running gc is stopped, and the run ends with `stopped: 'locked'`.
 */
export async function compactStorage(
  dir: string,
  opts: { root?: string; git?: string; deadline?: number; onRepoDone?: (gitDir: string) => void | Promise<void> } = {},
): Promise<CompactResult> {
  const root = opts.root ?? storageRoot();
  if (!(await isStorageDir(dir, root))) return { ok: false, reason: 'not-a-storage-dir' };
  const abs = path.resolve(dir);
  if (!existsSync(abs)) return { ok: true, repos: 0, failed: [], skipped: 0 }; // withSnapshotLock would create it
  const git = opts.git ?? findProgram('git');
  if (!git) return { ok: false, reason: 'no-git' };
  const deadline = opts.deadline ?? Infinity;
  /** Under the lock: why gc must not run now (a turn is running, or state.json references shadow trees). */
  const blocked = async (): Promise<'running' | 'busy-state' | undefined> => {
    if ((await readState(abs)).running) return 'running';
    if (await stateReferencesTrees(abs)) return 'busy-state';
    return undefined;
  };
  // The lock is taken per repo, never for the whole run, so a hook is not kept waiting behind a long gc. The checks
  // are repeated under the lock before every repo: a turn that has started stops the run.
  const first = await withSnapshotLock<CompactResult | { repos: string[]; outside: string[] }>(
    abs,
    async () => {
      const why = await blocked();
      return why ? { ok: false, reason: why } : shadowRepos(abs);
    },
    LOCK_WAIT_MS,
  );
  if (!first) return { ok: false, reason: 'locked' };
  if ('ok' in first) return first;
  const { repos, outside } = first;
  let done = 0;
  let skipped = 0;
  let stopped: 'running' | 'busy-state' | 'locked' | undefined;
  const failed: CompactFailure[] = outside.map((c) => ({
    repo: path.relative(abs, c).split(path.sep).join('/'),
    message: 'not inside the storage folder; left alone',
  }));
  for (const gitDir of repos) {
    if (stopped || Date.now() >= deadline) {
      skipped++;
      continue;
    }
    const outcome = await withSnapshotLock<{ error?: string; why?: 'running' | 'busy-state' | 'locked' }>(
      abs,
      async () => {
        const why = await blocked();
        if (why) return { why };
        const r = await runGc(git, gitDir, abs);
        return r.wanted ? { why: 'locked' } : r;
      },
      LOCK_WAIT_MS,
    );
    if (!outcome) {
      stopped = 'locked';
      skipped++;
    } else if (outcome.why) {
      stopped = outcome.why;
      skipped++;
    } else if (outcome.error) {
      failed.push({ repo: path.relative(abs, gitDir).split(path.sep).join('/'), message: outcome.error });
    } else done++;
    if (outcome && !outcome.why) await opts.onRepoDone?.(gitDir);
  }
  return { ok: true, repos: done, failed, skipped, ...(stopped ? { stopped } : {}) };
}

const plural = (n: number, what: string): string => `${n} ${what}${n === 1 ? '' : 's'}`;

/** "12 prompts", "12 prompts and 1 restore"; empty when there is no history. */
export function historyText(h: HistorySize): string {
  return [h.turns > 0 ? plural(h.turns, 'prompt') : '', h.restores > 0 ? plural(h.restores, 'restore') : ''].filter(Boolean).join(' and ');
}

export const MSG_MISSING_HINT = 'missing: the project folder was not found; it may also be on a drive that is not mounted now.';

function ago(at: number, now: number): string {
  const days = Math.max(0, Math.floor((now - at) / DAY_MS));
  return days === 0 ? 'today' : days === 1 ? '1 day ago' : `${days} days ago`;
}

/** Text of one Clean Up Storage row. Pure. */
export function formatRow(e: StorageEntry, now: number): { label: string; description: string; detail: string } {
  const parts = [`${(e.sizeBytes / 1048576).toFixed(1)} MB`, `last used ${ago(e.lastUsedAt, now)}`];
  if (e.pending > 0) parts.push(`${e.pending} pending`);
  if (e.historyUnreadable) parts.push('history could not be read');
  else if (historyText(e.history)) parts.push(`${historyText(e.history)} in history (${(e.history.bytes / 1048576).toFixed(1)} MB)`);
  if (e.missing) parts.push('missing');
  if (e.open) parts.push('open');
  if (e.running) parts.push('running');
  return { label: e.projectDir ?? e.id, description: parts.join(' · '), detail: e.missing ? `${e.dir}  (${MSG_MISSING_HINT})` : e.dir };
}
