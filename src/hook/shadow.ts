// Shadow-git snapshot: lets the hook notice files changed by tools it cannot see ahead of time
// (Bash: sed, rm, mv, codegen). All git state lives in <storageDir>/shadow.git (plus
// <storageDir>/shadow-nested/<sha1 of rel path>.git, one per git repo nested below the folder); the project's own
// .git, index and refs are never touched (a separate --git-dir with --work-tree is used, and every
// inherited GIT_* variable is dropped from the child environment).
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { baselinePath, toRelPath } from '../shared/paths';
import { writeBaseline } from './capture';

export const MAX_FILES = 20000;
export const SKIP_TTL_MS = 60 * 60 * 1000;
export const FILL_BUDGET_MS = 30000;
export const SNAPSHOT_BUDGET_MS = 20000;
const GC_TIMEOUT_MS = 15000;
const LOCK_STALE_MS = 2 * 60 * 1000;
const SLOW_MS = 10000;
const GIT_TIMEOUT_MS = 25000;
const STALE_LOCK_MS = 5 * 60 * 1000;
const GC_INTERVAL_MS = 24 * 60 * 60 * 1000;
const NESTED_DIR = 'shadow-nested';
const MAX_NESTED_DEPTH = 4;
const MAX_SCAN_DIRS = 5000;
/** Never searched for nested repos: dependency, build-output and tool-cache dirs. */
const SKIP_DIRS = new Set([
  'node_modules', '.git', '.hg', '.svn', 'dist', 'build', 'out', 'bin', 'obj', 'target', '.venv', 'venv',
  '__pycache__', '.next', '.nuxt', '.cache', '.gradle', '.idea', '.vscode', 'coverage', '.tox', '.mypy_cache',
]);

export interface ShadowOptions {
  /** Called synchronously; the caller is responsible for flushing before the process exits. */
  log?: (message: string) => void;
  gitPath?: string;
  maxFiles?: number;
  /** Wall-clock budget for fillBaselinesFromSnapshot (default 30 s). */
  fillBudgetMs?: number;
  /** Wall-clock budget for snapshot (default 20 s). */
  snapshotBudgetMs?: number;
  /** Absolute epoch-ms deadline; every git call is refused or time-limited against it. Set internally. */
  deadline?: number;
  /** Set internally for snapshot/fill (run under the snapshot lock, never gc): a failed or killed git removes its shadow repo's index.lock. */
  clearLockOnFailure?: boolean;
}

const GIT_CONFIG = [
  '-c', 'core.autocrlf=false',
  '-c', 'core.safecrlf=false',
  '-c', 'core.quotepath=false',
  '-c', 'core.longpaths=true',
  '-c', 'user.name=claude-review',
  '-c', 'user.email=noreply@local',
];

class GitMissingError extends Error {}
class BudgetError extends Error {}

function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.toUpperCase().startsWith('GIT_')) env[k] = v;
  return env;
}

/** One shadow work tree: the real folder (or nested repo) plus the shadow git dir that tracks it. */
interface Target {
  workTree: string;
  gitDir: string;
}

function topTarget(projectDir: string, storageDir: string): Target {
  return { workTree: projectDir, gitDir: path.join(storageDir, 'shadow.git') };
}

/** Nested repos get their own shadow git dir so each repo's own .gitignore applies to its work tree. */
function nestedTarget(projectDir: string, storageDir: string, rel: string): Target {
  return {
    workTree: path.join(projectDir, ...rel.split('/')),
    gitDir: path.join(storageDir, NESTED_DIR, `${crypto.createHash('sha1').update(rel).digest('hex')}.git`),
  };
}

function gitArgs(t: Target, args: string[]): string[] {
  return args[0] === 'init'
    ? [...GIT_CONFIG, ...args]
    : [`--git-dir=${t.gitDir}`, `--work-tree=${t.workTree}`, ...GIT_CONFIG, ...args];
}

/** Remove a lock our own (just failed or killed) git left in this shadow repo; Windows may need a moment to release it. */
async function removeIndexLock(gitDir: string): Promise<void> {
  const lock = path.join(gitDir, 'index.lock');
  for (let i = 0; i < 10; i++) {
    try {
      await fsp.rm(lock, { force: true });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

function git(t: Target, args: string[], opts: ShadowOptions): Promise<Buffer> {
  // Every call is checked against the caller's deadline and limited to what is left of it.
  const remaining = opts.deadline === undefined ? Infinity : opts.deadline - Date.now();
  if (remaining <= 0) return Promise.reject(new BudgetError(`time budget exhausted before git ${args[0]}`));
  const timeout = Math.max(1, Math.floor(Math.min(GIT_TIMEOUT_MS, remaining)));
  return new Promise((resolve, reject) => {
    execFile(
      opts.gitPath ?? 'git',
      gitArgs(t, args),
      { encoding: 'buffer', windowsHide: true, maxBuffer: 1024 * 1024 * 1024, env: cleanEnv(), timeout },
      (err, stdout, stderr) => {
        if (!err) return resolve(stdout);
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return reject(new GitMissingError('git not found'));
        const text = stderr.toString('utf8').trim();
        const failure = new Error(`git ${args[0]} failed: ${text || err.message}`);
        // A killed (timed out) or failed git may leave index.lock behind; clear it now instead of waiting for
        // STALE_LOCK_MS. A lock that merely blocked us belongs to someone else and is left alone.
        const killed = (err as { killed?: boolean }).killed === true || (err as { signal?: unknown }).signal != null;
        if (opts.clearLockOnFailure && args[0] !== 'init' && (killed || !/index\.lock/.test(text))) {
          removeIndexLock(t.gitDir).then(() => reject(failure), () => reject(failure));
        } else reject(failure);
      },
    );
  });
}

/** Escape a path for a gitignore-style exclude line. */
function excludeLine(rel: string): string {
  return `/${rel.replace(/[\\*?[\]]/g, '\\$&')}/`;
}

async function ensureRepo(t: Target, storageDir: string, excluded: string[], opts: ShadowOptions): Promise<void> {
  const gitDir = t.gitDir;
  let exists = true;
  try {
    await fsp.access(path.join(gitDir, 'HEAD'));
  } catch {
    exists = false;
  }
  if (!exists) {
    await fsp.mkdir(path.dirname(gitDir), { recursive: true });
    await git(t, ['init', '--bare', '-q', '--template=', gitDir], opts);
  }
  // Keep the shadow dir out of its own snapshots if storage ever lives inside the work tree, and keep nested repos
  // out of their parent's work tree (git would only see them as gitlinks, and fails on an unpopulated one).
  const lines: string[] = [];
  const rel = toRelPath(t.workTree, storageDir);
  if (rel !== undefined) lines.push(excludeLine(rel));
  for (const e of excluded) lines.push(excludeLine(e));
  await fsp.mkdir(path.join(gitDir, 'info'), { recursive: true });
  await fsp.writeFile(path.join(gitDir, 'info', 'exclude'), lines.length > 0 ? `${lines.join('\n')}\n` : '');
  // A shadow index written before the nested repos were excluded may still hold them as gitlinks.
  if (excluded.length > 0 && (await fsp.access(path.join(gitDir, 'index')).then(() => true, () => false))) {
    try {
      await git(t, ['rm', '--cached', '-r', '-q', '--ignore-unmatch', '--', ...excluded.map((e) => `:(literal)${e}`)], opts);
    } catch (e) {
      if (e instanceof GitMissingError || e instanceof BudgetError) throw e; // anything else: the add below still works
      opts.log?.(`rm --cached of nested repos failed (continuing): ${(e as Error).message.split('\n')[0]}`);
    }
  }
}

/** A killed hook can leave index.lock behind, which would break every later snapshot. */
async function clearStaleLock(gitDir: string): Promise<void> {
  const lock = path.join(gitDir, 'index.lock');
  try {
    const st = await fsp.stat(lock);
    if (Date.now() - st.mtimeMs > STALE_LOCK_MS) await fsp.rm(lock, { force: true });
  } catch {
    // no lock
  }
}

/**
 * Directories (relative, forward slashes) under `root` that hold their own `.git` (dir or file). Never descends into a
 * found repo or into heavy dirs; depth is bounded; `root` itself is never reported. `truncated` is set when the
 * directory cap or the deadline cut the scan short (what was found so far is still returned).
 */
export async function scanNestedRepos(root: string, skipDir?: string, deadline?: number): Promise<{ repos: string[]; truncated: boolean }> {
  const found: string[] = [];
  const skipAbs = skipDir ? path.resolve(skipDir) : undefined;
  let visited = 0;
  let truncated = false;
  async function walk(dir: string, rel: string[]): Promise<void> {
    if (visited++ > MAX_SCAN_DIRS || (deadline !== undefined && Date.now() > deadline)) {
      truncated = true;
      return;
    }
    let entries: import('node:fs').Dirent[];
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    if (rel.length > 0 && entries.some((e) => e.name === '.git')) {
      found.push(rel.join('/'));
      return;
    }
    if (rel.length >= MAX_NESTED_DEPTH) return;
    for (const e of entries) {
      if (!e.isDirectory() || SKIP_DIRS.has(e.name)) continue;
      const sub = path.join(dir, e.name);
      if (skipAbs && path.resolve(sub) === skipAbs) continue;
      await walk(sub, [...rel, e.name]);
    }
  }
  await walk(root, []);
  return { repos: found.sort(), truncated };
}

export async function findNestedRepos(root: string, skipDir?: string, deadline?: number): Promise<string[]> {
  return (await scanNestedRepos(root, skipDir, deadline)).repos;
}

/** Time for target `index` of `count`: an even share of what is left, so unused time carries forward and a slow target cannot starve the rest. */
function sliceOpts(opts: ShadowOptions, overall: number, index: number, count: number): ShadowOptions {
  const left = Math.max(0, overall - Date.now());
  return { ...opts, deadline: Date.now() + left / Math.max(1, count - index) };
}

// `add -A` exits non-zero ("'sub/' does not have a commit checked out") for a nested repo without
// a commit; with --ignore-errors everything else is still staged, so that error alone is tolerated.
const NESTED_REPO_ERR = /does not have a commit checked out|unable to index file|adding files failed/;
async function addAll(t: Target, opts: ShadowOptions): Promise<void> {
  try {
    await git(t, ['add', '-A', '--ignore-errors'], opts);
  } catch (e) {
    if (e instanceof GitMissingError || !NESTED_REPO_ERR.test((e as Error).message)) throw e;
    opts.log?.(`add reported (continuing): ${(e as Error).message.split('\n')[0]}`);
  }
}

function skipMarker(storageDir: string): string {
  return path.join(storageDir, 'shadow-skip.json');
}

async function skipActive(storageDir: string): Promise<boolean> {
  try {
    const m = JSON.parse(await fsp.readFile(skipMarker(storageDir), 'utf8'));
    return typeof m?.until === 'number' && m.until > Date.now();
  } catch {
    return false;
  }
}

async function setSkip(storageDir: string, reason: string): Promise<void> {
  try {
    await fsp.mkdir(storageDir, { recursive: true });
    await fsp.writeFile(skipMarker(storageDir), JSON.stringify({ reason, until: Date.now() + SKIP_TTL_MS }));
  } catch {
    // best effort
  }
}

function countNul(buf: Buffer): number {
  let n = 0;
  for (let i = buf.indexOf(0); i !== -1; i = buf.indexOf(0, i + 1)) n++;
  return n;
}

class TooManyFilesError extends Error {
  constructor(readonly count: number) {
    super(`${count} files`);
  }
}

/** Snapshot one work tree into its shadow repo; returns the tree sha. */
async function snapshotTarget(t: Target, storageDir: string, excluded: string[], opts: ShadowOptions): Promise<string> {
  await clearStaleLock(t.gitDir);
  await ensureRepo(t, storageDir, excluded, opts);
  const listing = await git(t, ['ls-files', '-z', '-o', '-c', '--exclude-standard'], opts);
  const count = countNul(listing);
  if (count > (opts.maxFiles ?? MAX_FILES)) throw new TooManyFilesError(count);
  await addAll(t, opts);
  return (await git(t, ['write-tree'], opts)).toString('utf8').trim();
}

export interface SnapshotResult {
  /** Tree sha of the opened folder itself (nested repos excluded); undefined when only nested repos succeeded. */
  tree?: string;
  /** Nested repo relative path (forward slashes) -> its tree sha. */
  nested: Record<string, string>;
  /** Every nested repo path found by the scan (also those that failed); store it so Stop need not scan again. */
  repos: string[];
}

/**
 * Snapshot every git repo nested below the opened folder (each as its own work tree), then the folder itself. Each
 * target gets its own share of the time budget, so one slow target cannot starve the others. Returns undefined when
 * nothing could be snapshotted. One target failing never stops the others.
 * A missing git or an oversized top-level folder is logged once and then skipped for an hour.
 */
export async function snapshotAll(
  projectDir: string,
  storageDir: string,
  options: ShadowOptions = {},
): Promise<SnapshotResult | undefined> {
  const started = Date.now();
  const overall = started + (options.snapshotBudgetMs ?? SNAPSHOT_BUDGET_MS);
  const opts: ShadowOptions = { ...options, deadline: overall, clearLockOnFailure: true };
  const log = opts.log ?? (() => {});
  if (await skipActive(storageDir)) return undefined;
  const result: SnapshotResult = { nested: {}, repos: [] };
  try {
    const scan = await scanNestedRepos(projectDir, storageDir, overall);
    result.repos = scan.repos;
    if (scan.truncated) log('nested scan truncated');
  } catch (e) {
    log(`nested repo scan failed: ${(e as Error).message}`);
  }
  const count = result.repos.length + 1; // nested repos first, the top level last
  let index = 0;
  for (const rel of result.repos) {
    const t = nestedTarget(projectDir, storageDir, rel);
    try {
      result.nested[rel] = await snapshotTarget(t, storageDir, [], sliceOpts(opts, overall, index, count));
    } catch (e) {
      if (e instanceof GitMissingError) {
        log('git not found; Bash tracking is off for 1 h');
        await setSkip(storageDir, 'git-missing');
        return undefined;
      }
      if (e instanceof TooManyFilesError) log(`nested snapshot skipped (${rel}): ${e.count} files exceeds ${opts.maxFiles ?? MAX_FILES}`);
      else log(`nested snapshot failed (${rel}): ${(e as Error).message}`);
    }
    index++;
  }
  try {
    result.tree = await snapshotTarget(topTarget(projectDir, storageDir), storageDir, result.repos, sliceOpts(opts, overall, index, count));
  } catch (e) {
    if (e instanceof GitMissingError) {
      log('git not found; Bash tracking is off for 1 h');
      await setSkip(storageDir, 'git-missing');
      return undefined;
    }
    if (e instanceof TooManyFilesError) {
      log(`snapshot skipped: ${e.count} files exceeds ${opts.maxFiles ?? MAX_FILES}; Bash tracking off for 1 h`);
      await setSkip(storageDir, 'too-many-files');
    } else if (e instanceof BudgetError || /timed out|ETIMEDOUT|killed/i.test((e as Error).message)) {
      log(`snapshot gave up at its time budget: ${(e as Error).message}`);
    } else log(`snapshot error: ${(e as Error).message}`);
  }
  const ms = Date.now() - started;
  if (ms > SLOW_MS) log(`snapshot slow: ${ms} ms`);
  return result.tree || Object.keys(result.nested).length > 0 ? result : undefined;
}

/**
 * Snapshot the opened folder into the shadow repo. Returns the snapshot tree SHA (usable directly with
 * `diff --cached`), or undefined when git is missing, the project is too big, or an error occurred.
 * Nested repos are excluded from it; use snapshotAll to snapshot those too.
 */
export async function snapshot(
  projectDir: string,
  storageDir: string,
  options: ShadowOptions = {},
): Promise<string | undefined> {
  return (await snapshotAll(projectDir, storageDir, options))?.tree;
}

interface RawEntry {
  status: string;
  rel: string;
  oldMode: string;
  oldSha: string;
  newMode: string;
}

/** Parse `diff --raw -z`: ":<om> <nm> <osha> <nsha> <S>\0<path>\0" records. */
function parseRaw(out: Buffer): RawEntry[] {
  const parts = out.toString('utf8').split('\0');
  const res: RawEntry[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const m = /^:(\d+) (\d+) ([0-9a-f]+) ([0-9a-f]+) (\w)/.exec(parts[i]);
    if (!m) continue;
    res.push({ oldMode: m[1], newMode: m[2], oldSha: m[3], status: m[5], rel: parts[i + 1] });
  }
  return res;
}

/**
 * Parse `git cat-file --batch` output for the requested shas, in order. A header other than
 * "<sha> <type> <size>" (`missing`, `ambiguous`, ...) has no body: that entry is skipped and parsing
 * goes on. A truncated body (killed process) ends parsing.
 */
export function parseCatBatch(buf: Buffer, shas: string[], log?: (m: string) => void): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  let pos = 0;
  for (const sha of shas) {
    const nl = buf.indexOf(10, pos);
    if (nl < 0) break;
    const header = buf.toString('utf8', pos, nl).split(' ');
    const size = Number(header[2]);
    if (header.length !== 3 || !Number.isInteger(size) || size < 0) {
      log?.(`cat-file: skipping ${sha}: ${header.slice(1).join(' ') || 'bad header'}`);
      pos = nl + 1;
      continue;
    }
    if (buf.length < nl + 1 + size) break;
    out.set(sha, buf.subarray(nl + 1, nl + 1 + size));
    pos = nl + 1 + size + 1;
  }
  return out;
}

/** Read blobs through one `git cat-file --batch` process; returns sha -> bytes (missing ones omitted). */
async function readBlobs(
  t: Target,
  shas: string[],
  deadline: number,
  opts: ShadowOptions,
): Promise<Map<string, Buffer>> {
  const result = new Map<string, Buffer>();
  if (shas.length === 0) return result;
  return new Promise((resolve) => {
    const child = spawn(opts.gitPath ?? 'git', gitArgs(t, ['cat-file', '--batch']), {
      windowsHide: true,
      env: cleanEnv(),
    });
    const chunks: Buffer[] = [];
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill();
      } catch {
        // already gone
      }
      for (const [k, v] of parseCatBatch(Buffer.concat(chunks), shas, opts.log)) result.set(k, v);
      resolve(result);
    };
    const timer = setTimeout(() => {
      opts.log?.('fill budget exceeded while reading blobs');
      finish();
    }, Math.max(1000, Math.floor(deadline - Date.now())));
    child.on('error', finish);
    child.stdout.on('data', (c: Buffer) => chunks.push(c));
    child.stdout.on('end', finish);
    child.stdin.on('error', () => {});
    child.stdin.end(shas.map((s) => `${s}\n`).join(''));
  });
}

/** Baselines for one work tree: files changed since `tree` that have none yet. `prefix` ('' or 'nested/rel/') is put in front of each relPath. */
async function fillTarget(
  t: Target,
  tree: string,
  prefix: string,
  excluded: string[],
  projectDir: string,
  storageDir: string,
  opts: ShadowOptions,
): Promise<number> {
  const log = opts.log ?? (() => {});
  const deadline = opts.deadline ?? Infinity;
  let created = 0;
  await clearStaleLock(t.gitDir);
  // Refresh the shadow index from the work tree so new files are seen, then compare to the snapshot.
  await ensureRepo(t, storageDir, excluded, opts);
  await addAll(t, opts);
  const out = await git(t, ['diff', '--cached', '--raw', '--no-abbrev', '-z', '--no-renames', tree], opts);
  const entries = parseRaw(out).filter((e) => {
    // 160000 = gitlink (nested repo), 040000 = directory: never baselines.
    const modes = [e.oldMode, e.newMode];
    return !modes.includes('160000') && !modes.includes('040000');
  });
  const todo: RawEntry[] = [];
  for (const e of entries) {
    try {
      await fsp.access(baselinePath(storageDir, prefix + e.rel));
      continue; // an existing baseline always wins
    } catch {
      todo.push(e);
    }
  }
  const blobs = await readBlobs(t, [...new Set(todo.filter((e) => e.status !== 'A').map((e) => e.oldSha))], deadline, opts);
  for (const e of todo) {
    if (Date.now() > deadline) {
      log(`fill stopped at budget; ${todo.length - created} candidates left`);
      break;
    }
    try {
      let buf: Buffer | undefined;
      if (e.status === 'A') buf = undefined;
      else if (e.status === 'M' || e.status === 'D' || e.status === 'T') {
        buf = blobs.get(e.oldSha);
        if (!buf) {
          log(`fill: no blob for ${prefix + e.rel}`);
          continue;
        }
      } else continue;
      if ((await writeBaseline(projectDir, storageDir, prefix + e.rel, buf)) === 'created') created++;
    } catch (err) {
      log(`fill: ${prefix + e.rel}: ${(err as Error).message}`);
    }
  }
  return created;
}

/**
 * Create baselines for files changed since the snapshot that have none yet. Returns count created.
 * `tree` is the opened folder's snapshot; `nested` maps nested repo paths to their snapshots, whose baselines are
 * written under the opened folder as `<nested path>/<path inside the repo>`. Each target fails on its own.
 */
export async function fillBaselinesFromSnapshot(
  projectDir: string,
  storageDir: string,
  tree: string | undefined,
  options: ShadowOptions = {},
  nested: Record<string, string> = {},
  /** Nested repo paths recorded at snapshot time; no scan happens here. Default: the keys of `nested`. */
  repos: string[] = Object.keys(nested),
): Promise<number> {
  const started = Date.now();
  const overall = started + (options.fillBudgetMs ?? FILL_BUDGET_MS);
  const opts: ShadowOptions = { ...options, deadline: overall, clearLockOnFailure: true };
  const log = opts.log ?? (() => {});
  let created = 0;
  const entries = Object.entries(nested);
  const count = entries.length + (tree ? 1 : 0); // nested repos first, the top level last
  let index = 0;
  for (const [rel, sha] of entries) {
    try {
      created += await fillTarget(nestedTarget(projectDir, storageDir, rel), sha, `${rel}/`, [], projectDir, storageDir, sliceOpts(opts, overall, index, count));
    } catch (e) {
      log(`nested fill error (${rel}): ${(e as Error).message}`);
    }
    index++;
  }
  if (tree) {
    try {
      created += await fillTarget(topTarget(projectDir, storageDir), tree, '', repos, projectDir, storageDir, sliceOpts(opts, overall, index, count));
    } catch (e) {
      log(`fill error: ${(e as Error).message}`);
    }
  }
  const ms = Date.now() - started;
  if (ms > SLOW_MS) log(`fill slow: ${ms} ms`);
  return created;
}

/** Optional housekeeping: call only after the state is unlocked. `gc --auto` at most once per 24 h, 15 s cap, on the folder's shadow repo and the nested ones; also prunes the older snapshots, which nothing references. */
export async function maybeGc(projectDir: string, storageDir: string, options: ShadowOptions = {}): Promise<void> {
  const stamp = path.join(storageDir, 'shadow-gc.stamp');
  try {
    const st = await fsp.stat(stamp);
    if (Date.now() - st.mtimeMs < GC_INTERVAL_MS) return;
  } catch {
    // never ran
  }
  try {
    await fsp.writeFile(stamp, String(Date.now()));
  } catch {
    return; // best effort
  }
  const targets: Target[] = [topTarget(projectDir, storageDir)];
  try {
    for (const name of await fsp.readdir(path.join(storageDir, NESTED_DIR))) {
      if (name.endsWith('.git')) targets.push({ workTree: projectDir, gitDir: path.join(storageDir, NESTED_DIR, name) });
    }
  } catch {
    // no nested shadows
  }
  for (const t of targets) {
    try {
      // Own time cap per repo; never clearLockOnFailure: gc runs outside the snapshot lock.
      await git(t, ['gc', '--auto', '-q'], { ...options, deadline: Date.now() + GC_TIMEOUT_MS, clearLockOnFailure: false });
    } catch {
      // best effort
    }
  }
}

/**
 * Run `fn` under an exclusive lock file (stale after 2 min) so parallel Bash calls in one turn cannot
 * both snapshot. Waits up to `waitMs` for the holder; returns undefined if the lock was not obtained.
 */
export async function withSnapshotLock<T>(storageDir: string, fn: () => Promise<T>, waitMs = 20000): Promise<T | undefined> {
  const lock = path.join(storageDir, 'snapshot.lock');
  await fsp.mkdir(storageDir, { recursive: true });
  const until = Date.now() + waitMs;
  for (;;) {
    try {
      await fsp.writeFile(lock, String(process.pid), { flag: 'wx' });
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      let retryNow = false;
      try {
        if (Date.now() - (await fsp.stat(lock)).mtimeMs > LOCK_STALE_MS) {
          await fsp.rm(lock, { force: true });
          retryNow = true;
        }
      } catch (err) {
        // Vanished between calls: retry at once. Anything else (EPERM / EBUSY from antivirus on Windows) waits
        // like a held lock, so it cannot spin the CPU until the hook times out.
        retryNow = (err as NodeJS.ErrnoException).code === 'ENOENT';
      }
      if (Date.now() > until) return undefined;
      if (retryNow) continue;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  try {
    return await fn();
  } finally {
    await fsp.rm(lock, { force: true }).catch(() => {});
  }
}
