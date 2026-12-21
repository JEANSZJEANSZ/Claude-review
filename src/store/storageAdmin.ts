/**
 * Pure-Node admin of the per-project storage folders under the storage root (no `vscode` import).
 * Only a direct child of the root whose name is 16 hex characters is a project folder; everything else
 * (`commit-msg/`, stray files, links) is never listed and never deleted.
 */
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { readState } from '../hook/state';
import { withSnapshotLock } from '../hook/shadow';
import { liveRoot, readRootMarker, storageRoot } from '../shared/paths';
import { retryTransient } from '../shared/retry';

export const STORAGE_ID_RE = /^[0-9a-f]{16}$/;
export const MSG_RUNNING = 'Claude is running in this folder; try again when it stops.';

export interface StorageEntry {
  id: string;
  dir: string;
  projectDir?: string;
  sizeBytes: number;
  lastUsedAt: number;
  pending: number;
  missing: boolean;
  open: boolean;
  running: boolean;
}

/** Number of before-copies (`baselines/*.json`) in a storage folder. */
export function pendingCount(storageDir: string): number {
  try {
    return readdirSync(path.join(storageDir, 'baselines')).filter((f) => f.endsWith('.json')).length;
  } catch {
    return 0;
  }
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
    out.push({
      id: d.name,
      dir,
      projectDir,
      sizeBytes: opts.sizes === false ? 0 : await dirSize(dir),
      lastUsedAt: lastUsed(dir),
      pending: pendingCount(dir),
      missing: projectDir !== undefined && !existsSync(projectDir),
      open: liveRoot(dir) !== undefined,
      running: (await readState(dir).catch(() => undefined))?.running === true,
    });
  }
  return out;
}

export type DeleteResult = { ok: true } | { ok: false; reason: 'running' | 'locked' | 'pending' | 'open' | 'not-a-storage-dir' | 'failed' };
export interface DeleteOptions {
  allowPending?: boolean;
  allowOpen?: boolean;
  root?: string;
}

// waitMs 0 makes one attempt (and one more right after stealing a stale lock): a live holder means refuse at once.
const LOCK_WAIT_MS = 0;
/** Name infix of a folder renamed aside by `deleteStorage`: `<id>.deleting-<8 hex>`. */
const ASIDE_INFIX = '.deleting-';
const ASIDE_RE = /^[0-9a-f]{16}\.deleting-[0-9a-f]{8}$/;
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

/**
 * Delete one project's storage folder, or refuse. Every check is repeated inside the snapshot lock, and nothing
 * is removed before all of them pass. The removal is atomic: the folder is renamed aside (to a name that is not a
 * storage id) and only then removed, so a half-deleted folder can never look like a valid one.
 */
export async function deleteStorage(dir: string, opts: DeleteOptions = {}): Promise<DeleteResult> {
  const root = opts.root ?? storageRoot();
  if (!(await isStorageDir(dir, root))) return { ok: false, reason: 'not-a-storage-dir' };
  const abs = path.resolve(dir);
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
      if ((await readState(abs)).running) return { ok: false, reason: 'running' };
      if (pendingCount(abs) > 0 && !opts.allowPending) return { ok: false, reason: 'pending' };
      if (liveRoot(abs) !== undefined && !opts.allowOpen) return { ok: false, reason: 'open' };
      const target = path.join(path.dirname(abs), `${path.basename(abs)}${ASIDE_INFIX}${crypto.randomBytes(4).toString('hex')}`);
      try {
        await retryTransient(() => fsp.rename(abs, target));
      } catch {
        return { ok: false, reason: 'failed' };
      }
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
  | { kind: 'refuse'; reason: 'running' | 'locked' }
  | { kind: 'delete' } // nothing pending: delete without asking
  | { kind: 'ask'; pending: number };

/**
 * What Disable should do about one folder's storage. Only decides what to ask: the delete itself goes through
 * `deleteStorage`, which re-checks everything under the lock. Creates nothing (a missing folder means `delete`).
 */
export async function planDisable(storageDir: string): Promise<DisablePlan> {
  if (!existsSync(storageDir)) return { kind: 'delete' }; // withSnapshotLock would create the folder
  if ((await readState(storageDir)).running) return { kind: 'refuse', reason: 'running' };
  const got = await withSnapshotLock(storageDir, async () => true, LOCK_WAIT_MS);
  if (got === undefined) return { kind: 'refuse', reason: 'locked' };
  const pending = pendingCount(storageDir);
  return pending > 0 ? { kind: 'ask', pending } : { kind: 'delete' };
}

const DAY_MS = 86_400_000;

/** True when auto-prune has never run or last ran 24 h or more ago. */
export function pruneDue(lastRunAt: number | undefined, now: number): boolean {
  return typeof lastRunAt !== 'number' || !Number.isFinite(lastRunAt) || now - lastRunAt >= DAY_MS;
}

export interface PruneResult {
  deleted: string[];
  skipped: { dir: string; reason: string }[];
  /** Leftover `<id>.deleting-<hex>` folders that were removed. */
  swept: string[];
}

/**
 * Auto-prune: delete storage folders unused for `pruneDays` days, and sweep leftovers of earlier deletes.
 * `pruneDays <= 0` turns everything off. Never deletes a folder with pending copies, one that is running, locked
 * or open in a live window (all re-checked inside the lock by `deleteStorage`, which is called with default options).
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
        if (e.running) skip('running');
        else if (e.pending > 0) skip('pending');
        else if (e.open) skip('open');
        else {
          const r = await deleteStorage(e.dir, { root });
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
      if (!ASIDE_RE.test(d.name) || !d.isDirectory() || d.isSymbolicLink()) continue;
      const full = path.join(root, d.name);
      try {
        const st = await fsp.lstat(full);
        if (!st.isDirectory() || st.isSymbolicLink()) continue;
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
  | { ok: false; reason: 'running' | 'locked' | 'busy-state' | 'not-a-storage-dir' };

const COMPACT_REPO_TIMEOUT_MS = 60_000;
/** Budget for one whole Compact run (all folders): no new repo is started after it. */
export const COMPACT_BUDGET_MS = 120_000;
// Same layout as shadow.ts (`topTarget` / `nestedTarget`): <dir>/shadow.git and <dir>/shadow-nested/<sha1>.git.
const SHADOW_TOP = 'shadow.git';
const SHADOW_NESTED = 'shadow-nested';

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
 * (a crashed run leaves these with `running: false`). An unreadable or invalid state.json also counts ("can't tell").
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
    return Boolean(st.snapshot) || nonEmptyObj(st.nestedSnapshots) || nonEmptyObj(st.calls);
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

type ExecErr = Error & { code?: unknown; killed?: boolean };

function gcMessage(err: ExecErr, stderr: string): string {
  if (err.code === 'ENOENT') return 'git not found';
  if (err.killed) return `timed out after ${COMPACT_REPO_TIMEOUT_MS / 1000} s`;
  const last = stderr.trim().split(/\r?\n/).filter(Boolean).pop();
  return last ? `${err.message.split(/\r?\n/)[0]} (${last})` : err.message;
}

/**
 * Run `git gc --prune=now` on a storage folder's shadow repos only (never the project's own repo), under the snapshot
 * lock, with no shell. Refuses while Claude runs, the lock is held, or state.json still references shadow trees (gc would
 * delete them at once). Failed repos are returned in `failed`; repos not started because `deadline` passed are counted in `skipped`.
 */
export async function compactStorage(
  dir: string,
  opts: { root?: string; git?: string; deadline?: number; onRepoDone?: (gitDir: string) => void | Promise<void> } = {},
): Promise<CompactResult> {
  const root = opts.root ?? storageRoot();
  if (!(await isStorageDir(dir, root))) return { ok: false, reason: 'not-a-storage-dir' };
  const abs = path.resolve(dir);
  if (!existsSync(abs)) return { ok: true, repos: 0, failed: [], skipped: 0 }; // withSnapshotLock would create it
  const git = opts.git ?? 'git';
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
    const outcome = await withSnapshotLock<{ err?: { e: ExecErr; stderr: string }; why?: 'running' | 'busy-state' }>(
      abs,
      async () => {
        const why = await blocked();
        if (why) return { why };
        const err = await new Promise<{ e: ExecErr; stderr: string } | undefined>((resolve) => {
          execFile(git, [`--git-dir=${gitDir}`, 'gc', '--prune=now'], { cwd: abs, env: gitEnv(), timeout: COMPACT_REPO_TIMEOUT_MS, windowsHide: true }, (e, _out, stderr) =>
            resolve(e ? { e, stderr: String(stderr ?? '') } : undefined),
          );
        });
        return { err };
      },
      LOCK_WAIT_MS,
    );
    if (!outcome) {
      stopped = 'locked';
      skipped++;
    } else if (outcome.why) {
      stopped = outcome.why;
      skipped++;
    } else if (outcome.err) {
      failed.push({ repo: path.relative(abs, gitDir).split(path.sep).join('/'), message: gcMessage(outcome.err.e, outcome.err.stderr) });
    } else done++;
    if (outcome && !outcome.why) await opts.onRepoDone?.(gitDir);
  }
  return { ok: true, repos: done, failed, skipped, ...(stopped ? { stopped } : {}) };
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
  if (e.missing) parts.push('missing');
  if (e.open) parts.push('open');
  if (e.running) parts.push('running');
  return { label: e.projectDir ?? e.id, description: parts.join(' · '), detail: e.missing ? `${e.dir}  (${MSG_MISSING_HINT})` : e.dir };
}
