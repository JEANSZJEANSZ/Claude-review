// Shadow-git snapshot: lets the hook notice files changed by tools it cannot see ahead of time
// (Bash: sed, rm, mv, codegen). All git state lives in <storageDir>/shadow.git (plus
// <storageDir>/shadow-nested/<sha1 of rel path>.git, one per git repo nested below the folder); the project's own
// .git, index and refs are never touched (a separate --git-dir with --work-tree is used, and every
// inherited GIT_* variable is dropped from the child environment).
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { lstatSync, promises as fsp, readFileSync } from 'node:fs';
import path from 'node:path';
import { findProgram, realGit } from '../commitMsg/which';
import { baselinePath, toRelPath } from '../shared/paths';
import type { BaselineRecord, CallWindow, NoticeKind } from '../shared/types';
import { isProbeFile, writeBaseline as writeBaselineRecord } from './capture';
import { gapsKey, readGaps, saveGaps, type Gaps, type TreeGaps } from './gaps';
import type { HistorySink } from './historyWriter';
import { readState } from './state';
import { editorSaveSkip, readUserSaves } from './userSaves';

export const MAX_FILES = 20000;
/** Gitignored files above this size are never captured (Bash may touch them, but they are not worth a shadow blob). */
export const IGNORED_MAX_BYTES = 1_048_576;
export const IGNORED_MAX_FILES = 2000;
/** Ignored entries stat-ed per target at most, so a repo full of big ignored files cannot stall a snapshot. */
export const IGNORED_MAX_EXAMINED = 10_000;
export const SKIP_TTL_MS = 60 * 60 * 1000;
export const FILL_BUDGET_MS = 30000;
export const SNAPSHOT_BUDGET_MS = 20000;
const GC_TIMEOUT_MS = 15000;
const LOCK_STALE_MS = 2 * 60 * 1000;
/** Default wait for the snapshot lock: short, because every shell call now takes it twice. */
const LOCK_WAIT_MS = 5000;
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
  /** `session_id` of the Claude session closing the call; stamped on every baseline written. */
  sessionId?: string;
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
  /** Cap on directories visited by the nested-repo scan (default MAX_SCAN_DIRS). */
  maxScanDirs?: number;
  /** Cap on gitignored files staged per work tree (default IGNORED_MAX_FILES). */
  ignoredMaxFiles?: number;
  /** Cap on gitignored entries examined per work tree (default IGNORED_MAX_EXAMINED). */
  ignoredMaxExamined?: number;
  /** Told about every condition that may have made the snapshot miss shell changes (the caller shows it to the user). Must not throw. */
  notice?: (kind: NoticeKind, message: string) => void;
  /** Starts the detached warm-up (`git add -A` in a wrapper that removes warm.json when it ends) after a timeout and returns its pid; default spawns the wrapper. Replaceable for tests. */
  spawnWarm?: (command: string, args: string[], env: NodeJS.ProcessEnv, warmFile: string) => number | undefined;
  /** Paths (relative to the opened folder, forward slashes) that must get no baseline from a diff, e.g. editor saves. Default: none. */
  skip?: (relPath: string) => boolean;
  /**
   * Paths the added-file guard refused in this run, for one notice per run. Set internally by diffSinceSnapshot and
   * newRepoBaselines, which then send the notice; a caller that passes its own set (several diffs in one hook run)
   * sends it itself with noteAddSkips.
   */
  addSkips?: Set<string>;
  /**
   * Set internally by diffSinceSnapshot: whether a file that differs from the snapshot must get no copy because somebody
   * wrote it while the snapshot was running (see snapshotWrites).
   */
  writtenMeanwhile?: (relPath: string, abs: string) => Promise<boolean>;
  /** false: the file system's creation time cannot be trusted, so no file may be recorded as added. Undefined means reliable (tests and older callers). The hook always sets it. */
  birthtimeReliable?: boolean;
  /** Where the history of the session's turn goes; absent: no history. It never changes which pending copies are made. */
  history?: HistorySink;
  /** Set internally by diffSinceSnapshot: start of the call, the time the content of its copies shows. */
  contentAt?: number;
}

/** What the snapshot-time scan knew; stored in state so Stop can tell a repo created mid-turn from one the scan missed. */
export interface ScanInfo {
  /** The scan was cut short (dir cap or deadline): repos missing from the list may still have existed. */
  truncated: boolean;
  /** Epoch ms when the snapshot (and its scan) started. */
  at: number;
}

const GIT_CONFIG = [
  '-c', 'core.autocrlf=false',
  '-c', 'core.safecrlf=false',
  '-c', 'core.quotepath=false',
  '-c', 'core.longpaths=true',
  '-c', 'core.checkStat=default', // the user's git may be set to compare less, and would miss a replaced file
  '-c', 'core.trustctime=true',
  '-c', 'gc.autoDetach=false', // a gc in the background would outlive our time limit
  '-c', 'user.name=claude-review',
  '-c', 'user.email=noreply@local',
  '-c', 'core.fsmonitor=', // only speeds git up, and names a program to run
];

class GitMissingError extends Error {}
class BudgetError extends Error {}
/** A detached warm-up git is still indexing this target: it must not be touched until the warm-up ends. */
class WarmingError extends Error {}

/**
 * Git by its full path. By name, Windows would take a `git.exe` from the project, where Claude Code runs the hook; the
 * variable against that (see runHook) has no effect in Node 18 and 20.
 */
function gitProgram(opts: ShadowOptions): string | undefined {
  if (opts.gitPath) return opts.gitPath;
  const found = findProgram('git');
  return found && realGit(found);
}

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

function git(t: Target, args: string[], opts: ShadowOptions, input?: Buffer): Promise<Buffer> {
  // Every call is checked against the caller's deadline and limited to what is left of it.
  const remaining = opts.deadline === undefined ? Infinity : opts.deadline - Date.now();
  if (remaining <= 0) return Promise.reject(new BudgetError(`time budget exhausted before git ${args[0]}`));
  const program = gitProgram(opts);
  if (!program) return Promise.reject(new GitMissingError('git not found'));
  const timeout = Math.max(1, Math.floor(Math.min(GIT_TIMEOUT_MS, remaining)));
  return new Promise((resolve, reject) => {
    const child = execFile(
      program,
      gitArgs(t, args),
      { encoding: 'buffer', windowsHide: true, maxBuffer: 1024 * 1024 * 1024, env: cleanEnv(), timeout },
      (err, stdout, stderr) => {
        if (!err) return resolve(stdout);
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return reject(new GitMissingError('git not found'));
        const text = stderr.toString('utf8').trim();
        const killed = (err as { killed?: boolean }).killed === true || (err as { signal?: unknown }).signal != null;
        const failure = new Error(`git ${args[0]} ${killed ? 'timed out (killed)' : 'failed'}: ${text || err.message}`);
        // A killed (timed out) or failed git may leave index.lock behind; clear it now instead of waiting for
        // STALE_LOCK_MS. A lock that merely blocked us belongs to someone else and is left alone.
        if (opts.clearLockOnFailure && args[0] !== 'init' && (killed || !/index\.lock/.test(text))) {
          removeIndexLock(t.gitDir).then(() => reject(failure), () => reject(failure));
        } else reject(failure);
      },
    );
    if (input) {
      child.stdin?.on('error', () => {});
      child.stdin?.end(input);
    }
  });
}

function exists(file: string): Promise<boolean> {
  return fsp.access(file).then(() => true, () => false);
}

/**
 * Overrides the project's .gitattributes: copies must hold the bytes of the file. Without this git stores CRLF files with
 * LF (`text=auto`) and Git LFS files as a small pointer text, and Undo would write that into the user's file.
 */
const RAW_ATTRIBUTES = '* -text -ident !filter !working-tree-encoding\n';

/** What can make git change content. Git for Windows comes with a system file that only sets `diff`. */
const CONVERTING = /(^|[\s!-])(text|crlf|eol|ident|filter|working-tree-encoding)\b/m;

/** Whether the user's or the system's git attributes file may change content. True when git cannot say where they are (before 2.42). */
async function globalAttributesConvert(t: Target, opts: ShadowOptions): Promise<boolean> {
  try {
    const vars = (await git(t, ['var', '-l'], opts)).toString('utf8');
    const files = [...vars.matchAll(/^GIT_ATTR_(?:SYSTEM|GLOBAL)=(.+?)\r?$/gm)].map((m) => m[1]);
    for (const f of files) {
      const text = await fsp.readFile(path.resolve(t.workTree, f), 'utf8').catch((e) => (e.code === 'ENOENT' || e.code === 'ENOTDIR' ? '' : 'text')); // unreadable: may convert
      if (CONVERTING.test(text)) return true;
    }
    return files.length === 0;
  } catch (e) {
    if (e instanceof GitMissingError || e instanceof BudgetError) throw e;
    return true;
  }
}

/**
 * Write RAW_ATTRIBUTES. The index of a shadow repo made before 0.6.1 holds converted content and is built again if the
 * project (`listing`: its files) has a .gitattributes, or git is set up to convert content everywhere. Not while a call
 * window is open: its tree holds converted content too, and every such file would show up as changed.
 */
async function useRawContent(t: Target, storageDir: string, listing: Buffer, opts: ShadowOptions): Promise<void> {
  const file = path.join(t.gitDir, 'info', 'attributes');
  if (await exists(file)) return;
  const index = path.join(t.gitDir, 'index');
  if (await exists(index)) {
    if (Object.keys((await readState(storageDir)).calls ?? {}).length > 0) return;
    if (nulList(listing).some((f) => path.posix.basename(f) === '.gitattributes') || (await globalAttributesConvert(t, opts))) await fsp.rm(index, { force: true });
  }
  await fsp.writeFile(file, RAW_ATTRIBUTES);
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

/** A warm.json older than this is dead, whatever its pid says (pids get reused; a healthy warm-up ends itself after WARM_RUN_MS). */
const WARM_MAX_MS = 15 * 60 * 1000;
/** The warm-up wrapper kills its git after this long. */
const WARM_RUN_MS = 10 * 60 * 1000;

function warmFile(gitDir: string): string {
  return path.join(gitDir, 'warm.json');
}

/**
 * Whether a warm-up for this shadow git dir counts as running: warm.json exists, is under WARM_MAX_MS old, and either has
 * no pid yet (provisional, written before the spawn) or names a live pid. Anything else is dead and its file is removed.
 * Nothing is ever killed here: a reused pid could belong to an unrelated process.
 */
async function warmAlive(gitDir: string): Promise<boolean> {
  let rec: { pid?: unknown; startedAt?: unknown };
  try {
    rec = JSON.parse(await fsp.readFile(warmFile(gitDir), 'utf8'));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false;
    rec = {}; // unreadable or corrupt: dead, removed below
  }
  let alive = false;
  if (typeof rec?.startedAt === 'number' && Date.now() - rec.startedAt <= WARM_MAX_MS) {
    if (rec.pid === undefined) alive = true; // provisional
    else if (typeof rec.pid === 'number' && Number.isInteger(rec.pid) && rec.pid > 0) {
      try {
        process.kill(rec.pid, 0);
        alive = true;
      } catch (e) {
        alive = (e as NodeJS.ErrnoException).code === 'EPERM';
      }
    }
  }
  if (!alive) await fsp.rm(warmFile(gitDir), { force: true }).catch(() => {});
  return alive;
}

/**
 * Before touching a target: refuse while its warm-up runs; after a warm-up that ended, its index.lock (if any) is stale
 * at once. Otherwise the usual 5 min staleness applies. (This is the shadow repo's index.lock, not snapshot.lock.)
 */
async function beginTarget(t: Target): Promise<void> {
  const hadWarm = await fsp.access(warmFile(t.gitDir)).then(() => true, () => false);
  if (hadWarm) {
    if (await warmAlive(t.gitDir)) throw new WarmingError('still indexing (warm-up running)');
    await fsp.rm(path.join(t.gitDir, 'index.lock'), { force: true }).catch(() => {});
    return;
  }
  await clearStaleLock(t.gitDir);
}

/** Runs the git command, kills it after WARM_RUN_MS, and deletes warm.json whenever it ends (success, failure or timeout). */
const WARM_WRAPPER = `
const { spawn } = require('child_process');
const fs = require('fs');
const [warm, cmd, ...args] = process.argv.slice(1);
const done = () => { try { fs.rmSync(warm, { force: true }); } catch {} process.exit(0); };
let child;
try { child = spawn(cmd, args, { stdio: 'ignore', windowsHide: true }); } catch { done(); }
const timer = setTimeout(() => { try { child.kill(); } catch {} done(); }, ${WARM_RUN_MS});
child.on('error', done);
child.on('exit', () => { clearTimeout(timer); done(); });
`;

/** Default spawner: a detached node wrapper (see WARM_WRAPPER) around the git command; returns the wrapper's pid. */
export function spawnWarmWrapper(command: string, args: string[], env: NodeJS.ProcessEnv, warm: string, runMs?: number): number | undefined {
  const script = runMs === undefined ? WARM_WRAPPER : WARM_WRAPPER.replace(String(WARM_RUN_MS), String(runMs));
  const child = spawn(process.execPath, ['-e', script, warm, command, ...args], { detached: true, stdio: 'ignore', windowsHide: true, env });
  child.on('error', () => {});
  child.unref();
  return child.pid;
}

/**
 * After a timeout killed `git add -A` before it wrote the shadow index, build the index in a detached, unref'd wrapper so
 * the next turn finds it warm. Only for a work tree whose file count is known and within the cap (an unbounded add on a huge
 * tree is what timed out). warm.json is written provisionally (no pid) before the spawn and completed after, so a
 * concurrent hook never starts a second one; the wrapper removes it when git ends. Never throws. Returns whether one started.
 */
async function startWarmUp(t: Target, opts: ShadowOptions, count: number | undefined): Promise<boolean> {
  try {
    if (count === undefined || count > (opts.maxFiles ?? MAX_FILES)) return false;
    if (!(await fsp.access(path.join(t.gitDir, 'HEAD')).then(() => true, () => false))) return false; // repo never initialised
    if (await warmAlive(t.gitDir)) return false;
    const cmd = gitProgram(opts);
    if (!cmd) return false;
    const startedAt = Date.now();
    try {
      await fsp.writeFile(warmFile(t.gitDir), JSON.stringify({ startedAt }), { flag: 'wx' });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false; // another hook got there first
      throw e;
    }
    const args = gitArgs(t, ['add', '-A', '--ignore-errors']);
    let pid: number | undefined;
    try {
      pid = opts.spawnWarm ? opts.spawnWarm(cmd, args, cleanEnv(), warmFile(t.gitDir)) : spawnWarmWrapper(cmd, args, cleanEnv(), warmFile(t.gitDir));
    } finally {
      if (pid === undefined) await fsp.rm(warmFile(t.gitDir), { force: true }).catch(() => {});
    }
    if (pid === undefined) return false;
    // The wrapper may already have finished and removed the file: then leave it removed.
    if (await fsp.access(warmFile(t.gitDir)).then(() => true, () => false)) await fsp.writeFile(warmFile(t.gitDir), JSON.stringify({ pid, startedAt }));
    opts.log?.(`warm-up started (pid ${pid}) for ${t.workTree}`);
    return true;
  } catch (e) {
    opts.log?.(`warm-up not started: ${(e as Error).message}`);
    return false;
  }
}

function note(opts: ShadowOptions, kind: NoticeKind, message: string): void {
  try {
    opts.notice?.(kind, message);
  } catch {
    // a notice must never break a snapshot
  }
}

/**
 * Directories (relative, forward slashes) under `root` that hold their own `.git` (dir or file), including repos nested
 * inside found repos. Never descends into heavy dirs; depth is bounded; `root` itself is never reported. `truncated` is set when the
 * directory cap or the deadline cut the scan short (what was found so far is still returned).
 */
export async function scanNestedRepos(
  root: string,
  skipDir?: string,
  deadline?: number,
  maxDirs: number = MAX_SCAN_DIRS,
): Promise<{ repos: string[]; truncated: boolean }> {
  const found: string[] = [];
  const skipAbs = skipDir ? path.resolve(skipDir) : undefined;
  let visited = 0;
  let truncated = false;
  // Breadth first: shallow repos are found before the cap can be spent on the insides of deeper ones.
  let level: { dir: string; rel: string[] }[] = [{ dir: root, rel: [] }];
  while (level.length > 0 && !truncated) {
    const next: { dir: string; rel: string[] }[] = [];
    for (const { dir, rel } of level) {
      if (visited++ > maxDirs || (deadline !== undefined && Date.now() > deadline)) {
        truncated = true;
        break;
      }
      let entries: import('node:fs').Dirent[];
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      if (rel.length > 0 && entries.some((e) => e.name === '.git')) found.push(rel.join('/')); // keep descending: repos can nest
      if (rel.length >= MAX_NESTED_DEPTH) continue;
      for (const e of entries) {
        if (!e.isDirectory() || SKIP_DIRS.has(e.name)) continue;
        const sub = path.join(dir, e.name);
        if (skipAbs && path.resolve(sub) === skipAbs) continue;
        next.push({ dir: sub, rel: [...rel, e.name] });
      }
    }
    level = next;
  }
  return { repos: found.sort(), truncated };
}

export async function findNestedRepos(root: string, skipDir?: string, deadline?: number): Promise<string[]> {
  return (await scanNestedRepos(root, skipDir, deadline)).repos;
}

/** Repos strictly below `rel` ('' = the top level), relative to `rel`'s work tree: what that target must exclude. */
export function childrenOf(repos: string[], rel: string): string[] {
  if (rel === '') return [...repos];
  const prefix = `${rel}/`;
  return repos.filter((r) => r.startsWith(prefix)).map((r) => r.slice(prefix.length));
}

/** Time for target `index` of `count`: an even share of what is left, so unused time carries forward and a slow target cannot starve the rest. */
function sliceOpts(opts: ShadowOptions, overall: number, index: number, count: number): ShadowOptions {
  const left = Math.max(0, overall - Date.now());
  return { ...opts, deadline: Date.now() + left / Math.max(1, count - index) };
}

// `add -A` exits non-zero ("'sub/' does not have a commit checked out") for a nested repo without
// a commit; with --ignore-errors everything else is still staged, so that error alone is tolerated.
const NESTED_REPO_ERR = /does not have a commit checked out|unable to index file|adding files failed/;
/** Returns false when git skipped something: the index then lacks it, or still has an older version of it. */
async function addAll(t: Target, opts: ShadowOptions): Promise<boolean> {
  try {
    await git(t, ['add', '-A', '--ignore-errors'], opts);
    return true;
  } catch (e) {
    const text = (e as Error).message;
    // A killed add wrote no index at all, whatever it reported before.
    if (e instanceof GitMissingError || text.startsWith('git add timed out') || !NESTED_REPO_ERR.test(text)) throw e;
    opts.log?.(`add reported (continuing): ${text.split('\n')[0]}`);
    return false;
  }
}

const NS = 1_000_000_000n;
/** How much is read per snapshot to tell files of the same size and time apart. */
const TWIN_MAX_BYTES = 64 * 1024 * 1024;
/** One entry of `ls-files -z --stage --debug`: mode, content hash, name, creation time (`ctime`, on Windows), modified time, size. */
const DEBUG_ENTRY = /(\d{6}) ([0-9a-f]{40,64}) \d\t([^\0]+)\0  ctime: \d+:(\d+)\n  mtime: (\d+):(\d+)\n  dev: .*\n  uid: .*\n  size: (\d+)\t.*\n/g;

/** Whether the file holds something else than the blob `sha`. False when it cannot be read: `git add` reports that. */
function differsFrom(abs: string, sha: string): boolean {
  try {
    const buf = readFileSync(abs);
    return crypto.createHash(sha.length === 40 ? 'sha1' : 'sha256').update(`blob ${buf.length}\0`).update(buf).digest('hex') !== sha;
  } catch {
    return false;
  }
}

/**
 * Files that were replaced and that `git add -A` would not notice. Git for Windows compares the size and the times in
 * whole seconds, while copying or moving a file over another one keeps the modified time, and the files of one checkout
 * often share the second. The index does hold the exact times, so a time that differs only within the second shows it.
 * Files written right after each other can even share the exact time: such "twins" are told apart by their content.
 * What git finds by itself is not returned. Never throws, except for a missing git or the budget.
 */
async function replacedFiles(t: Target, opts: ShadowOptions): Promise<string[]> {
  if (process.platform !== 'win32' || !(await exists(path.join(t.gitDir, 'index')))) return [];
  const checkTime = () => {
    if (Date.now() > (opts.deadline ?? Infinity)) throw new BudgetError('time budget exhausted while looking for replaced files');
  };
  try {
    const text = (await git(t, ['ls-files', '-z', '--stage', '--debug'], opts)).toString('utf8');
    const entries = [...text.matchAll(DEBUG_ENTRY)].map(([, mode, sha, rel, born, sec, ns, size]) => ({ mode, sha, rel, born, sec, ns, size, key: `${size}:${sec}:${ns}` }));
    if (entries.length === 0 && text.length > 0) opts.log?.('replaced files: the times in the index could not be read');
    const contents = new Map<string, string>(); // size and time -> content hash; '' when files with other contents share them
    for (const e of entries) contents.set(e.key, (contents.get(e.key) ?? e.sha) === e.sha ? e.sha : '');
    const found: string[] = [];
    let bytes = 0;
    let unread = 0;
    for (const [i, e] of entries.entries()) {
      // Thousands of files: the calls that wait are several times faster here than the others.
      if (i % 200 === 0) checkTime();
      const abs = path.join(t.workTree, e.rel);
      const st = lstatSync(abs, { bigint: true, throwIfNoEntry: false });
      if (!st || st.mtimeNs / NS !== BigInt(e.sec) || st.size !== BigInt(e.size)) continue;
      if (st.mtimeNs % NS !== BigInt(e.ns) || st.birthtimeNs % NS !== BigInt(e.born)) found.push(e.rel);
      else if (contents.get(e.key) === '' && e.mode.startsWith('100')) {
        bytes += Number(e.size);
        if (bytes > TWIN_MAX_BYTES) unread++;
        else if (differsFrom(abs, e.sha)) found.push(e.rel);
      }
    }
    if (unread > 0) opts.log?.(`replaced files: ${unread} file(s) that share size and time with another one were not compared (too much to read)`);
    return found;
  } catch (e) {
    if (e instanceof GitMissingError || e instanceof BudgetError) throw e;
    opts.log?.(`looking for replaced files failed (continuing): ${firstLine(e)}`);
    return [];
  }
}

/** Make git read these files again, whatever their times say. False when it could not. */
async function readAgain(t: Target, files: string[], opts: ShadowOptions): Promise<boolean> {
  if (files.length === 0) return true;
  try {
    await git(t, ['add', '--renormalize', '--ignore-errors', '--pathspec-from-file=-', '--pathspec-file-nul'], opts, literalPaths(files));
    return true;
  } catch (e) {
    if (e instanceof GitMissingError || isTimeout(e)) throw e;
    opts.log?.(`reading ${files.length} replaced file(s) again failed: ${firstLine(e)}`);
    return false;
  }
}

/** For --pathspec-from-file. :(literal) so a name with glob characters cannot match other files. */
function literalPaths(files: string[]): Buffer {
  return Buffer.from(files.map((f) => `:(literal)${f}`).join('\0'));
}

/** A repo whose `.git` was born this much before a window's start counts as older than the window (clock and FS slack). */
const BIRTH_SLACK_MS = 2000;

/**
 * Slack for the added-file guard (and the ignored files staged at Post): none. `since` is taken when the snapshot
 * starts (or see START_SLACK_MS), and a call's own files are written only after the whole snapshot has finished and the
 * Pre hook has returned (tens of ms at the very least), which is far more than file-system clock granularity (NTFS ~16 ms,
 * Linux coarse clock one tick). Any slack here would only widen the unsafe direction: a file born just before the call, absent from
 * the pre-call tree, would be marked as added and deleted by Undo.
 */
const ADD_BIRTH_SLACK_MS = 0;

/**
 * A window also knows when its snapshot was finished. A file born during the snapshot is not in the tree, but it was made
 * by the user or another program: the command had not started yet. The slack is for the coarse clock of file systems.
 */
const START_SLACK_MS = 50;

/**
 * The added-file guard: may a file found now, but absent from the pre-call tree, be recorded as `existed:false`?
 * Only when it was born at or after the window start. A file born earlier, or of unknown age (birth time 0, which some
 * file systems report, or no window start), existed before the call: the tree merely did not hold it (gitignored,
 * capped, un-ignored, a folder that became a repo). Undo of `existed:false` deletes the file, and its content was never
 * captured, so such a file gets no baseline at all.
 */
async function bornInWindow(abs: string, since: number | undefined, reliable?: boolean): Promise<{ ok: boolean; unknown: boolean }> {
  if (reliable === false) return { ok: false, unknown: true }; // creation time follows chmod here: every file is of unknown age
  let born = 0;
  try {
    born = (await fsp.stat(abs)).birthtimeMs;
  } catch {
    // vanished or unreadable: unknown
  }
  if (since === undefined || !(born > 0)) return { ok: false, unknown: true };
  return { ok: born >= since - ADD_BIRTH_SLACK_MS, unknown: false };
}

/** Whether the clock of the disk that holds `dir` keeps up with ours: not a network drive that is behind, nor one with coarse steps. */
async function clockKeepsUp(dir: string): Promise<boolean> {
  const probe = path.join(dir, `.claude-review-probe-${process.pid}-${crypto.randomBytes(4).toString('hex')}`); // see isProbeFile
  try {
    const before = Date.now();
    await fsp.writeFile(probe, '', { flag: 'wx' });
    return (await fsp.stat(probe)).ctimeMs >= before - START_SLACK_MS;
  } catch {
    return false;
  } finally {
    await fsp.rm(probe, { force: true }).catch(() => {});
  }
}

/**
 * For files written between the start of a snapshot and `startedAt`, by the user or another program. Git may have read
 * them before or after that, so what differs from the snapshot may be the user's own text. Two signs:
 * - All times of the file lie in between: the command, which started later, did not write it. A tool that sets an old
 *   modified time still moves the change time. But a copy made by Windows (copy, Copy-Item, robocopy) takes over the change
 *   time of its source, so an older time says nothing, and neither do whole seconds (a disk with steps of 1 or 2 s).
 * - The editor saved it in between: if the times do not say that this was the last change, nobody knows which text the
 *   snapshot holds. These files are added to `unsure`, and get no copy unless the command deleted them.
 */
function snapshotWrites(storageDir: string, window: { scan?: ScanInfo; startedAt?: number }, opts: ShadowOptions, unsure: Set<string>): ShadowOptions['writtenMeanwhile'] {
  const { scan, startedAt } = window;
  if (!scan || startedAt === undefined) return undefined; // an old turn snapshot
  const log = opts.log ?? (() => {});
  const saved = editorSaveSkip(readUserSaves(storageDir).filter((s) => s.at < startedAt), scan.at, log);
  const clocks = new Map<number, Promise<boolean>>(); // per disk, asked only when a file needs it
  const untouched = async (abs: string): Promise<boolean> => {
    const st = await fsp.stat(abs).catch(() => undefined);
    if (!st || [st.ctimeMs, st.mtimeMs].some((ms) => !(ms > 0) || ms % 1000 === 0)) return false;
    if (st.ctimeMs < scan.at - START_SLACK_MS || Math.max(st.ctimeMs, st.mtimeMs, st.birthtimeMs) >= startedAt - START_SLACK_MS) return false;
    if (!clocks.has(st.dev)) clocks.set(st.dev, clockKeepsUp(path.dirname(abs)));
    return clocks.get(st.dev) as Promise<boolean>;
  };
  return async (relPath, abs) => {
    if (await untouched(abs)) {
      log(`skipped (written while the snapshot ran, not by the call): ${relPath}`);
      return true;
    }
    if (!saved(relPath)) return false;
    unsure.add(relPath);
    return exists(abs); // deleted by the command: an older text is better than none, and Undo overwrites nothing
  };
}

/**
 * The only way the shell/MCP capture path writes a baseline. `buf` defined: the file's pre-call content
 * (`existed:true`), written as is. `buf` undefined (`existed:false`, Undo deletes the file): written only when the file
 * passed the added-file guard (bornInWindow), with no exceptions. Otherwise nothing is written and
 * `skipped add (file older than call): <rel>` is logged.
 */
async function writeShellBaseline(
  projectDir: string,
  storageDir: string,
  relPath: string,
  buf: Buffer | undefined,
  abs: string,
  since: number | undefined,
  opts: ShadowOptions,
  /** Mode of the file's entry in the pre-call tree. */
  treeMode?: string,
): Promise<'created' | 'exists' | 'skipped'> {
  if (isProbeFile(relPath)) return 'skipped'; // a left-over creation-time probe: never tracked, not a "skip" worth a notice
  if (buf === undefined) {
    const b = await bornInWindow(abs, since, opts.birthtimeReliable);
    if (!b.ok) {
      opts.log?.(`skipped add (file older than call): ${relPath}${b.unknown ? ' [birth time unknown]' : ''}`);
      opts.addSkips?.add(relPath);
      await blockHistory(relPath, abs, since, opts);
      return 'skipped';
    }
  }
  const mode = treeMode === undefined ? undefined : permissions(treeMode);
  let result: 'created' | 'exists';
  try {
    result = await writeBaselineRecord(projectDir, storageDir, relPath, buf, opts.sessionId, { contentAt: opts.contentAt, mode });
  } catch (e) {
    await opts.history?.save(relPath, buf, { contentAt: opts.contentAt, mode }); // the history does not depend on the review
    throw e;
  }
  await opts.history?.save(relPath, buf, { contentAt: opts.contentAt, mode, ...(result === 'created' ? { pending: baselinePath(storageDir, relPath) } : {}) });
  return result;
}

/**
 * A file that gets no copy and that the call did touch: what it holds from now on is not how it was, so no later copy of
 * it in this turn may say so. An untouched one still is, and a later copy of it is right.
 */
async function blockHistory(relPath: string, abs: string, since: number | undefined, opts: ShadowOptions): Promise<void> {
  if (opts.history && (await touchedSince(abs, since))) await opts.history.block(relPath);
}

/** The permission bits a git tree entry stands for; none on Windows. */
function permissions(treeMode: string): number | undefined {
  if (process.platform === 'win32') return undefined;
  return treeMode === '100755' ? 0o755 : treeMode === '100644' ? 0o644 : undefined;
}

/** An added path that the pre-call snapshot left out, or may have left out: its content was not saved, so it gets no copy. */
function refuseAdd(relPath: string, opts: ShadowOptions): void {
  opts.log?.(`skipped add (not in the snapshot, but may have existed): ${relPath}`);
  opts.addSkips?.add(relPath);
}

const BIRTHTIME_MESSAGE = "New files created by shell commands can't be shown as added on this filesystem.";

/** One notice per run when the added-file guard refused files. */
export function noteAddSkips(opts: ShadowOptions): void {
  const n = opts.addSkips?.size ?? 0;
  if (n > 0 && opts.birthtimeReliable === false) {
    // The refusal is the file system's, not the files' age: one notice that says so, once per run.
    note(opts, 'birthtime-unreliable', BIRTHTIME_MESSAGE);
    return;
  }
  if (n > 0) note(opts, 'fill-incomplete', `${n} file(s) that appeared during a shell call were older than the call (or of unknown age) and are not shown as added`);
}

/**
 * How stageIgnored picks files. `snapshot` (Pre): every small ignored file, up to the caps; the rest goes into `gaps`.
 * `diff` (Post/Stop): only files born at or after `since - ADD_BIRTH_SLACK_MS`, because anything staged now that is not in
 * the window's tree shows up as added, and Undo would delete it. A pre-existing file left out by a cap is picked up by the next snapshot
 * instead, where it does no harm. `since` undefined (window start unknown) stages nothing.
 */
type IgnoredMode = { kind: 'snapshot'; gaps: Gaps } | { kind: 'diff'; since: number | undefined };

/** `ls-files -z` output as a list of paths. */
function nulList(buf: Buffer): string[] {
  return buf.toString('utf8').split('\0').filter((f) => f.length > 0);
}

/**
 * Remove from the shadow index the ignored files it holds that have grown over IGNORED_MAX_BYTES (`add -A` would
 * otherwise rehash and store them on every call). Runs before `add -A`. Failures are logged; a missing git or the
 * budget is rethrown.
 */
async function unstageBigIgnored(t: Target, opts: ShadowOptions): Promise<void> {
  if (!(await fsp.access(path.join(t.gitDir, 'index')).then(() => true, () => false))) return;
  const log = opts.log ?? (() => {});
  try {
    const big: string[] = [];
    for (const rel of nulList(await git(t, ['ls-files', '-z', '-c', '-i', '--exclude-standard'], opts))) {
      try {
        const st = await fsp.stat(path.join(t.workTree, ...rel.split('/')));
        if (st.isFile() && st.size > IGNORED_MAX_BYTES) big.push(rel);
      } catch {
        // gone: add -A records the deletion
      }
    }
    if (big.length === 0) return;
    await git(t, ['rm', '--cached', '-q', '--ignore-unmatch', '--pathspec-from-file=-', '--pathspec-file-nul'], opts, literalPaths(big));
    log(`unstaged ${big.length} ignored file(s) now over ${IGNORED_MAX_BYTES} bytes: ${big.slice(0, 5).join(', ')}${big.length > 5 ? ', ...' : ''}`);
  } catch (e) {
    if (e instanceof GitMissingError || e instanceof BudgetError) throw e;
    log(`unstaging big ignored files failed (continuing): ${firstLine(e)}`);
  }
}

/**
 * Stage the small gitignored regular files of one work tree (Bash may change `.env` and the like), which `add -A`
 * skips. Ignored directories are never entered (ls-files --directory collapses them). Failures are logged, never thrown,
 * except a missing git, which the caller must see.
 */
async function stageIgnored(t: Target, opts: ShadowOptions, mode: IgnoredMode): Promise<void> {
  const log = opts.log ?? (() => {});
  const maxFiles = opts.ignoredMaxFiles ?? IGNORED_MAX_FILES;
  const maxExamined = opts.ignoredMaxExamined ?? IGNORED_MAX_EXAMINED;
  const keep: string[] = [];
  let listed = false;
  try {
    if (mode.kind === 'diff' && opts.birthtimeReliable === false) {
      log('ignored files: creation time unreliable; no new ignored files staged');
      return;
    }
    if (mode.kind === 'diff' && mode.since === undefined) {
      log('ignored files: window start unknown; no new ignored files staged');
      return;
    }
    const all = nulList(await git(t, ['ls-files', '-z', '-o', '-i', '--exclude-standard', '--directory'], opts));
    listed = true;
    let examined = 0;
    let noBirth = 0;
    for (const rel of all) {
      if (rel.endsWith('/')) continue;
      if (keep.length >= maxFiles) {
        log(`ignored files capped at ${maxFiles}`);
        note(opts, 'ignored-cap', `ignored files capped at ${maxFiles.toLocaleString('en-US')}; changes to the rest are not tracked`);
        break;
      }
      if (examined >= maxExamined) {
        log(`ignored entries examined capped at ${maxExamined} (${keep.length} staged)`);
        note(opts, 'ignored-cap', `stopped after checking ${maxExamined.toLocaleString('en-US')} ignored files; changes to the rest are not tracked`);
        break;
      }
      examined++;
      try {
        const st = await fsp.stat(path.join(t.workTree, ...rel.split('/')));
        if (!st.isFile() || st.size > IGNORED_MAX_BYTES) continue;
        if (mode.kind === 'diff') {
          if (!(st.birthtimeMs > 0)) {
            noBirth++; // unknown age: may have existed before the window, so never call it added
            continue;
          }
          if (st.birthtimeMs < (mode.since as number) - ADD_BIRTH_SLACK_MS) continue; // existed before the window
        }
        keep.push(rel);
      } catch {
        // vanished or unreadable: nothing to capture
      }
    }
    if (mode.kind === 'snapshot') {
      const kept = new Set(keep);
      // git also lists a folder that holds only ignored files, followed by those files: such a folder is no gap itself.
      mode.gaps.left = all.filter((f, i) => (f.endsWith('/') ? !all[i + 1]?.startsWith(f) : !kept.has(f)));
    }
    if (noBirth > 0) log(`ignored files: ${noBirth} not staged (no birth time on this file system, so their age is unknown)`);
    if (keep.length === 0) return;
    // --ignore-errors: one unreadable file must
    // not stop the rest; git still exits non-zero for it, which is logged below.
    await git(t, ['add', '-f', '--ignore-errors', '--pathspec-from-file=-', '--pathspec-file-nul'], opts, literalPaths(keep));
  } catch (e) {
    if (e instanceof GitMissingError) throw e;
    if (mode.kind === 'snapshot') {
      mode.gaps.left.push(...keep); // some or all of them are not in the tree
      if (!listed) mode.gaps.capped = true;
    }
    log(`ignored staging failed: ${(e as Error).message.split('\n')[0]}`);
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

function firstLine(e: unknown): string {
  return (e as Error).message.split('\n')[0];
}

function isTimeout(e: unknown): boolean {
  return e instanceof BudgetError || /timed out|ETIMEDOUT|killed/i.test((e as Error).message);
}

function countText(count: number | undefined): string {
  return count === undefined ? '' : ` (${count.toLocaleString('en-US')} files)`;
}

/** Snapshot one work tree into its shadow repo; returns the tree sha. What the tree does not hold is added to `found`. */
async function snapshotTarget(t: Target, storageDir: string, excluded: string[], opts: ShadowOptions, info: { count?: number }, found: Map<string, Gaps>): Promise<string> {
  await beginTarget(t);
  await ensureRepo(t, storageDir, excluded, opts);
  const listing = await git(t, ['ls-files', '-z', '-o', '-c', '--exclude-standard'], opts);
  const count = countNul(listing);
  info.count = count;
  if (count > (opts.maxFiles ?? MAX_FILES)) throw new TooManyFilesError(count);
  await useRawContent(t, storageDir, listing, opts);
  await unstageBigIgnored(t, opts);
  const gaps: Gaps = { left: [], unread: [], capped: false };
  const replaced = await replacedFiles(t, opts);
  const readReplaced = await readAgain(t, replaced, opts);
  // What still differs from the index right after an add that failed for some files are those files.
  if (!(await addAll(t, opts))) gaps.unread = nulList(await git(t, ['ls-files', '-z', '-m', '-o', '--exclude-standard'], opts));
  if (!readReplaced) gaps.unread.push(...replaced);
  await stageIgnored(t, opts, { kind: 'snapshot', gaps });
  const tree = (await git(t, ['write-tree'], opts)).toString('utf8').trim();
  found.set(gapsKey(t.gitDir, tree), gaps);
  return tree;
}

export interface SnapshotResult {
  /** Tree sha of the opened folder itself (nested repos excluded); undefined when only nested repos succeeded. */
  tree?: string;
  /** Nested repo relative path (forward slashes) -> its tree sha. */
  nested: Record<string, string>;
  /** Every nested repo path found by the scan (also those that failed); store it so Stop need not scan again. */
  repos: string[];
  /** Whether that scan was complete, and when it ran; store both with `repos`. */
  scan: ScanInfo;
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
  const overall = Math.min(started + (options.snapshotBudgetMs ?? SNAPSHOT_BUDGET_MS), options.deadline ?? Infinity);
  const opts: ShadowOptions = { ...options, deadline: overall, clearLockOnFailure: true };
  const log = opts.log ?? (() => {});
  if (await skipActive(storageDir)) return undefined;
  const result: SnapshotResult = { nested: {}, repos: [], scan: { truncated: false, at: started } };
  const gaps = new Map<string, Gaps>();
  try {
    const scan = await scanNestedRepos(projectDir, storageDir, overall, opts.maxScanDirs);
    result.repos = scan.repos;
    result.scan.truncated = scan.truncated;
    if (scan.truncated) {
      log('nested scan truncated');
      note(opts, 'scan-truncated', 'the search for nested git repos was cut short; repos created or changed inside them may be missed');
    }
  } catch (e) {
    result.scan.truncated = true;
    log(`nested repo scan failed: ${(e as Error).message}`);
  }
  const count = result.repos.length + 1; // nested repos first, the top level last
  let index = 0;
  // At most one warm-up per run: a folder of many nested repos must not start a crowd of concurrent `git add -A`.
  // Targets still cold are warmed by later runs (a warming target is skipped quickly, leaving time for the others).
  let warmed = false;
  const warmOnce = async (t: Target, n: number | undefined, what: string) => {
    if (warmed) {
      log(`warm-up not started for ${what}: one already started in this run`);
      return;
    }
    warmed = await startWarmUp(t, opts, n);
  };
  for (const rel of result.repos) {
    const t = nestedTarget(projectDir, storageDir, rel);
    const info: { count?: number } = {};
    try {
      result.nested[rel] = await snapshotTarget(t, storageDir, childrenOf(result.repos, rel), sliceOpts(opts, overall, index, count), info, gaps);
    } catch (e) {
      if (e instanceof GitMissingError) {
        log('git not found; Bash tracking is off for 1 h');
        note(opts, 'git-missing', 'git was not found; shell changes are not tracked for 1 hour');
        await setSkip(storageDir, 'git-missing');
        return undefined;
      }
      if (e instanceof TooManyFilesError) {
        log(`nested snapshot skipped (${rel}): ${e.count} files exceeds ${opts.maxFiles ?? MAX_FILES}`);
        note(opts, 'too-many-files', `nested repo ${rel} skipped: ${e.count.toLocaleString('en-US')} files is over the limit of ${(opts.maxFiles ?? MAX_FILES).toLocaleString('en-US')}`);
      } else if (e instanceof WarmingError) {
        log(`nested snapshot skipped (${rel}): ${e.message}`);
        note(opts, 'snapshot-timeout', `${e.message}: ${rel}`);
      } else if (isTimeout(e)) {
        log(`nested snapshot gave up at its time budget (${rel}): ${(e as Error).message}`);
        note(opts, 'snapshot-timeout', `snapshot of ${rel} timed out${countText(info.count)}`);
        await warmOnce(t, info.count, rel);
      } else log(`nested snapshot failed (${rel}): ${(e as Error).message}`);
    }
    index++;
  }
  const top = topTarget(projectDir, storageDir);
  const topInfo: { count?: number } = {};
  try {
    result.tree = await snapshotTarget(top, storageDir, result.repos, sliceOpts(opts, overall, index, count), topInfo, gaps);
  } catch (e) {
    if (e instanceof GitMissingError) {
      log('git not found; Bash tracking is off for 1 h');
      note(opts, 'git-missing', 'git was not found; shell changes are not tracked for 1 hour');
      await setSkip(storageDir, 'git-missing');
      return undefined;
    }
    if (e instanceof TooManyFilesError) {
      log(`snapshot skipped: ${e.count} files exceeds ${opts.maxFiles ?? MAX_FILES}; Bash tracking off for 1 h`);
      note(opts, 'too-many-files', `${e.count.toLocaleString('en-US')} files is over the limit of ${(opts.maxFiles ?? MAX_FILES).toLocaleString('en-US')}; shell changes are not tracked for 1 hour`);
      await setSkip(storageDir, 'too-many-files');
    } else if (e instanceof WarmingError) {
      log(`snapshot skipped: ${e.message}`);
      note(opts, 'snapshot-timeout', e.message);
    } else if (isTimeout(e)) {
      log(`snapshot gave up at its time budget: ${(e as Error).message}`);
      note(opts, 'snapshot-timeout', `snapshot timed out${countText(topInfo.count)}`);
      await warmOnce(top, topInfo.count, 'the folder');
    } else log(`snapshot error: ${(e as Error).message}`);
  }
  if (gaps.size > 0 && !(await saveGaps(storageDir, gaps))) {
    log('cannot write shadow-gaps.json; snapshot not used');
    note(opts, 'fill-incomplete', 'could not store what the snapshot left out; shell changes of a call are not recorded');
    return undefined;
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
  const program = gitProgram(opts);
  if (shas.length === 0 || !program) return result;
  return new Promise((resolve) => {
    const child = spawn(program, gitArgs(t, ['cat-file', '--batch']), {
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

/** Paths among `rels` (relative to the target) that are untracked and gitignored there. Never throws (a failure means none). */
async function ignoredUntracked(t: Target, rels: string[], opts: ShadowOptions): Promise<Set<string>> {
  if (rels.length === 0) return new Set();
  try {
    // ls-files has no --pathspec-from-file: pass the paths as arguments, in chunks that stay under command-line limits.
    const res = new Set<string>();
    for (let i = 0; i < rels.length; i += 50) {
      const out = await git(t, ['ls-files', '-z', '-o', '-i', '--exclude-standard', '--', ...rels.slice(i, i + 50).map((f) => `:(literal)${f}`)], opts);
      for (const f of nulList(out)) res.add(f);
    }
    return res;
  } catch (e) {
    if (e instanceof GitMissingError || e instanceof BudgetError) throw e;
    opts.log?.(`ignored check failed (continuing): ${firstLine(e)}`);
    return new Set();
  }
}

/**
 * For paths that are in the index now but not in the pre-call tree: may the file have existed before the call? `raw` is the
 * whole diff between the two. Without a complete list of gaps this holds for every ignored file, and for every file when
 * a .gitignore changed too, because then nobody can say which files were ignored before.
 */
async function leftOut(t: Target, raw: RawEntry[], gaps: TreeGaps | undefined, anyAdded: boolean, opts: ShadowOptions): Promise<(rel: string) => boolean> {
  if (!anyAdded) return () => false;
  // A repo the scan did not enter is only a gitlink in the tree. Its files show up when its .git is removed.
  const links = raw.filter((e) => e.oldMode === '160000').map((e) => `${e.rel}/`);
  const known = (rel: string) => gaps?.left(rel) === true || links.some((l) => rel.startsWith(l));
  if (gaps && !gaps.capped) return known;
  if (raw.some((e) => path.posix.basename(e.rel) === '.gitignore')) return () => true;
  const ignored = new Set(nulList(await git(t, ['ls-files', '-z', '-c', '-i', '--exclude-standard'], opts)));
  return (rel) => ignored.has(rel) || known(rel);
}

interface FillStatus {
  complete: boolean;
  passed?: string[];
}

/** Written or moved here at or after `since`, or shortly before (coarse file times). Unknown: yes. */
async function touchedSince(abs: string, since: number | undefined): Promise<boolean> {
  if (since === undefined) return true;
  return fsp.lstat(abs).then((st) => Math.max(st.mtimeMs, st.ctimeMs) >= since - BIRTH_SLACK_MS, () => true);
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
  /** Set `complete` to false when a candidate was left undone (error, missing blob, budget) so the caller can retry later. `passed`: see diffSinceSnapshot. */
  status: FillStatus = { complete: true },
  /** Epoch ms the window's snapshot started (undefined: unknown); decides which ignored files may count as new. */
  since?: number,
  /** Repos (relative to this work tree) created since the snapshot: excluded here, their files are left to newRepoBaselines. */
  fresh: string[] = [],
): Promise<number> {
  const log = opts.log ?? (() => {});
  const deadline = opts.deadline ?? Infinity;
  let created = 0;
  await beginTarget(t);
  // Refresh the shadow index from the work tree so new files are seen, then compare to the snapshot.
  await ensureRepo(t, storageDir, [...excluded, ...fresh], opts);
  await unstageBigIgnored(t, opts);
  if (!(await readAgain(t, await replacedFiles(t, opts), opts))) status.complete = false;
  await addAll(t, opts);
  await stageIgnored(t, opts, { kind: 'diff', since });
  const out = await git(t, ['diff', '--cached', '--raw', '--no-abbrev', '-z', '--no-renames', tree], opts);
  const freshPrefixes = fresh.map((r) => `${r}/`);
  const raw = parseRaw(out);
  let entries = raw.filter((e) => {
    // 160000 = gitlink (nested repo), 040000 = directory: never baselines. 120000 = symlink: Undo would write the link
    // text into the file it points to.
    if ([e.oldMode, e.newMode].some((m) => m === '160000' || m === '040000' || m === '120000')) return false;
    if (freshPrefixes.some((p) => e.rel.startsWith(p))) return false; // newRepoBaselines compares these with this tree
    return !opts.skip?.(prefix + e.rel);
  });
  // Links get no copy at all, so the history of this turn cannot bring a changed one back.
  if (raw.some((e) => (e.oldMode === '120000' || e.newMode === '120000') && !opts.skip?.(prefix + e.rel))) await opts.history?.missed();
  // A D/M for an ignored file that is still there but now over the size cap is the unstage above, not a change by
  // Claude: no baseline (Undo would put the old content back over the grown file).
  const big: string[] = [];
  for (const e of entries) {
    if (e.status === 'A') continue;
    try {
      const st = await fsp.stat(path.join(t.workTree, ...e.rel.split('/')));
      if (st.isFile() && st.size > IGNORED_MAX_BYTES) big.push(e.rel);
    } catch {
      // gone: a real deletion
    }
  }
  if (big.length > 0) {
    const ign = await ignoredUntracked(t, big, opts);
    if (ign.size > 0) {
      entries = entries.filter((e) => !(e.status !== 'A' && ign.has(e.rel)));
      log(`no baseline for ${ign.size} ignored file(s) over ${IGNORED_MAX_BYTES} bytes`);
    }
  }
  // An added path (`existed:false`: Undo deletes it) goes through the added-file guard in writeShellBaseline: it must
  // have been born inside the window. A path the tree merely did not hold (gitignored, capped, un-ignored by a
  // .gitignore edit, moved in or renamed, which keeps the birth time) is a user file and gets no baseline.
  const todo: RawEntry[] = [];
  const pending: RawEntry[] = []; // changed by the call and pending already: only the history may need them
  for (const e of entries) {
    try {
      await fsp.access(baselinePath(storageDir, prefix + e.rel));
    } catch {
      todo.push(e);
      continue;
    }
    // An existing baseline always wins. A path the tree did not hold may be older than the window: its times decide.
    if (e.status !== 'A' || (await touchedSince(path.join(t.workTree, ...e.rel.split('/')), since))) {
      status.passed?.push(prefix + e.rel);
      pending.push(e);
    }
  }
  const gaps = todo.length > 0 ? await readGaps(storageDir, gapsKey(t.gitDir, tree)) : undefined;
  const mayHaveExisted = await leftOut(t, raw, gaps, todo.some((e) => e.status === 'A'), opts);
  let unread = 0;
  const blobs = await readBlobs(t, [...new Set(todo.filter((e) => e.status !== 'A').map((e) => e.oldSha))], deadline, opts);
  let done = 0;
  for (const e of todo) {
    if (Date.now() > deadline) {
      log(`fill stopped at budget; ${todo.length - done} candidates left`);
      note(opts, 'fill-budget', `ran out of time recording changes (${todo.length - done} files left)`);
      status.complete = false;
      break;
    }
    done++;
    if (gaps?.unread(e.rel)) {
      log(`no baseline (git could not read it before the call): ${prefix + e.rel}`);
      await blockHistory(prefix + e.rel, path.join(t.workTree, ...e.rel.split('/')), since, opts);
      unread++;
      continue;
    }
    if (await opts.writtenMeanwhile?.(prefix + e.rel, path.join(t.workTree, ...e.rel.split('/')))) continue;
    if (e.status === 'A' && mayHaveExisted(e.rel)) {
      refuseAdd(prefix + e.rel, opts);
      await blockHistory(prefix + e.rel, path.join(t.workTree, ...e.rel.split('/')), since, opts);
      continue;
    }
    try {
      let buf: Buffer | undefined;
      if (e.status === 'A') buf = undefined;
      else if (e.status === 'M' || e.status === 'D' || e.status === 'T') {
        buf = blobs.get(e.oldSha);
        if (!buf) {
          log(`fill: no blob for ${prefix + e.rel}`);
          status.complete = false;
          continue;
        }
      } else continue;
      const r = await writeShellBaseline(projectDir, storageDir, prefix + e.rel, buf, path.join(t.workTree, ...e.rel.split('/')), since, opts, e.oldMode);
      if (r === 'created') created++;
      else if (r === 'exists') status.passed?.push(prefix + e.rel);
    } catch (err) {
      log(`fill: ${prefix + e.rel}: ${(err as Error).message}`);
      status.complete = false;
    }
  }
  if (unread > 0) note(opts, 'fill-incomplete', `${unread} file(s) could not be read before a shell call; changes to them are not shown`);
  if (opts.history && pending.length > 0) await fillHistory(t, tree, prefix, pending, raw, storageDir, opts, since);
  return created;
}

/**
 * History copies for files that have a pending copy, so fillTarget leaves them alone: each turn needs its own starting
 * point. The added-file rule is the same as for pending copies. A failure only marks the turn incomplete.
 */
async function fillHistory(
  t: Target,
  tree: string,
  prefix: string,
  entries: RawEntry[],
  raw: RawEntry[],
  storageDir: string,
  opts: ShadowOptions,
  since: number | undefined,
): Promise<void> {
  const history = opts.history!;
  const deadline = opts.deadline ?? Infinity;
  try {
    const todo: RawEntry[] = [];
    // An edit while the window was open saved a later state than the one before the call: say so if they differ.
    const later: { e: RawEntry; rec: BaselineRecord }[] = [];
    const ended = await history.ended();
    const again: RawEntry[] = []; // copied already, and changed after the turn ended
    for (const e of entries) {
      if (Date.now() > deadline) return await history.missed();
      if (!(await history.has(prefix + e.rel))) {
        todo.push(e);
        continue;
      }
      if (ended) again.push(e);
      if (opts.contentAt !== undefined) {
        const rec = await history.savedAfter(prefix + e.rel, opts.contentAt);
        if (rec) later.push({ e, rec });
      }
    }
    if (todo.length === 0 && later.length === 0 && again.length === 0) return;
    const gaps = todo.length > 0 ? await readGaps(storageDir, gapsKey(t.gitDir, tree)) : undefined;
    const mayHaveExisted = await leftOut(t, raw, gaps, todo.some((e) => e.status === 'A'), opts);
    const blobs = await readBlobs(t, [...new Set([...todo, ...again, ...later.map((l) => l.e)].filter((e) => e.status !== 'A').map((e) => e.oldSha))], deadline, opts);
    for (const { e, rec } of later) {
      const before = blobs.get(e.oldSha);
      if (e.status === 'A' ? rec.existed : !before || !rec.existed || !before.equals(Buffer.from(rec.content, rec.encoding))) await history.missed();
    }
    for (const e of again) {
      const before = e.status === 'A' ? undefined : blobs.get(e.oldSha);
      if (e.status === 'A' || before) await history.save(prefix + e.rel, before, { contentAt: opts.contentAt });
    }
    for (const e of todo) {
      if (Date.now() > deadline) return await history.missed();
      const abs = path.join(t.workTree, ...e.rel.split('/'));
      if (gaps?.unread(e.rel)) {
        await history.block(prefix + e.rel); // these were all touched by the call
        await history.missed();
        continue;
      }
      if (await opts.writtenMeanwhile?.(prefix + e.rel, abs)) continue;
      let buf: Buffer | undefined;
      if (e.status === 'A') {
        if (mayHaveExisted(e.rel) || !(await bornInWindow(abs, since, opts.birthtimeReliable)).ok) {
          await history.block(prefix + e.rel);
          await history.missed();
          continue;
        }
      } else {
        buf = blobs.get(e.oldSha);
        if (!buf) {
          await history.missed();
          continue;
        }
      }
      await history.save(prefix + e.rel, buf, { contentAt: opts.contentAt, mode: permissions(e.oldMode) });
    }
  } catch (err) {
    opts.log?.(`history: fill: ${firstLine(err)}`);
    await history.missed();
  }
}

/** The pre-call trees a new repo's files are looked up in: the folder's and each known nested repo's. */
interface PreTrees {
  tree?: string;
  nested: Record<string, string>;
}

/** Fresh repos: found now, not in `knownRepos`, and (with `since`) whose `.git` was born after the snapshot. */
interface FreshScan {
  fresh: string[];
  /** Every repo the scan found now (excluded from their parents' work trees). */
  all: string[];
}

/**
 * Repos that appeared below the folder since `knownRepos` was recorded. Undefined when the check cannot be trusted
 * (the snapshot-time scan was truncated). Never throws for one repo.
 */
async function findFreshRepos(projectDir: string, storageDir: string, knownRepos: string[], opts: ShadowOptions, since?: ScanInfo): Promise<FreshScan | undefined> {
  const log = opts.log ?? (() => {});
  if (since?.truncated) {
    log('new repo check skipped: the snapshot-time nested scan was truncated');
    return undefined;
  }
  const scan = await scanNestedRepos(projectDir, storageDir, opts.deadline, opts.maxScanDirs);
  if (scan.truncated) {
    log('new repo scan truncated');
    note(opts, 'scan-truncated', 'the search for newly created git repos was cut short; files in them may be missed');
  }
  const known = new Set(knownRepos);
  const fresh: string[] = [];
  for (const rel of scan.repos) {
    if (known.has(rel)) continue;
    if (since) {
      try {
        // birthtimeMs is 0 where unsupported: then the truncation flag alone decides.
        const st = await fsp.stat(path.join(projectDir, ...rel.split('/'), '.git'));
        const born = opts.birthtimeReliable === false ? 0 : st.birthtimeMs;
        if (born > 0 && born < since.at - BIRTH_SLACK_MS) continue; // existed before the snapshot
      } catch {
        continue; // .git vanished
      }
    }
    fresh.push(rel);
  }
  return { fresh, all: scan.repos };
}

/** The deepest known repo that contains `rel` ('' = the opened folder). */
function knownParent(rel: string, knownRepos: string[]): string {
  let best = '';
  for (const k of knownRepos) if (rel.startsWith(`${k}/`) && k.length > best.length) best = k;
  return best;
}

/**
 * Old content of the files under `sub` in a parent's pre-call tree: path below `sub` -> blob sha, and whether it is a
 * symlink. An empty map when the tree has no such folder; undefined when the tree cannot
 * be read (then nobody can say which files are new).
 */
async function oldFilesUnder(t: Target, tree: string, sub: string, opts: ShadowOptions): Promise<Map<string, { sha: string; link: boolean; mode: string }> | undefined> {
  try {
    const out = await git(t, ['ls-tree', '-r', '-z', '--full-tree', `${tree}:${sub}`], opts);
    const map = new Map<string, { sha: string; link: boolean; mode: string }>();
    for (const rec of nulList(out)) {
      const m = /^(\d+) (\w+) ([0-9a-f]+)\t(.*)$/s.exec(rec);
      if (m && m[2] === 'blob') map.set(m[4], { sha: m[3], link: m[1] === '120000', mode: m[1] });
    }
    return map;
  } catch (e) {
    if (e instanceof GitMissingError || e instanceof BudgetError) throw e;
    if (/not a valid object name|not a tree object|does not exist|invalid object name/i.test((e as Error).message)) return new Map();
    opts.log?.(`pre-call tree unreadable for ${sub}: ${firstLine(e)}`);
    await opts.history?.missed();
    return undefined;
  }
}

/**
 * Baselines for repos created since the snapshot. A file that was already in the parent's pre-call tree (a `git init`
 * in an existing folder) gets its old content (`existed:true`), or nothing when unchanged; a file deleted since gets its
 * old content too. A file absent from that tree is `existed:false` only when the snapshot did not leave it out and it
 * passes the added-file guard (born inside the window); otherwise it is skipped and logged. An existing baseline always wins. Never throws for one repo's failure.
 */
async function freshRepoBaselines(
  projectDir: string,
  storageDir: string,
  knownRepos: string[],
  found: FreshScan,
  opts: ShadowOptions,
  since: ScanInfo | undefined,
  status: FillStatus,
  trees: PreTrees | undefined,
): Promise<number> {
  const log = opts.log ?? (() => {});
  const deadline = opts.deadline ?? Infinity;
  let created = 0;
  for (const rel of found.fresh) {
    if (Date.now() > deadline) {
      log('new repo scan stopped at budget');
      status.complete = false;
      break;
    }
    try {
      const t = nestedTarget(projectDir, storageDir, rel);
      await beginTarget(t);
      await ensureRepo(t, storageDir, childrenOf(found.all, rel), opts);
      const files = nulList(await git(t, ['ls-files', '-z', '-o', '-c', '--exclude-standard'], opts));
      if (files.length > (opts.maxFiles ?? MAX_FILES)) {
        log(`new repo ${rel}: ${files.length} files exceeds cap`);
        continue;
      }
      // The parent's pre-call tree: the folder's, or the deepest known nested repo holding this one.
      const parent = knownParent(rel, knownRepos);
      const parentTree = trees ? (parent === '' ? trees.tree : trees.nested[parent]) : undefined;
      const pt = parent === '' ? topTarget(projectDir, storageDir) : nestedTarget(projectDir, storageDir, parent);
      const sub = parent === '' ? rel : rel.slice(parent.length + 1);
      const old = parentTree ? await oldFilesUnder(pt, parentTree, sub, opts) : undefined;
      // Files of repos nested inside this new one belong to them, not to this repo.
      const inner = childrenOf(found.all, rel).map((r) => `${r}/`);
      const current = new Set(files);
      const deleted: string[] = [];
      if (old) {
        for (const f of old.keys()) {
          if (current.has(f) || inner.some((p) => f.startsWith(p))) continue;
          const gone = await fsp.lstat(path.join(t.workTree, ...f.split('/'))).then(() => false, () => true);
          if (gone) deleted.push(f);
        }
      }
      const shas = old ? [...new Set([...files, ...deleted].filter((f) => old.has(f)).map((f) => old.get(f)!.sha))] : [];
      const blobs = await readBlobs(pt, shas, deadline, opts);
      const gaps = parentTree ? await readGaps(storageDir, gapsKey(pt.gitDir, parentTree)) : undefined;
      // Without the old files and a complete list of what the snapshot left out, files can only be new when the call made
      // the repo's folder itself (a clone).
      const allNew = !old || !gaps || gaps.capped ? (await bornInWindow(t.workTree, since?.at, opts.birthtimeReliable)).ok : true;
      let skippedOld = 0;
      for (const f of [...files, ...deleted]) {
        if (Date.now() > deadline) {
          status.complete = false;
          break; // the next repo's check logs it
        }
        const full = `${rel}/${f}`;
        const inTree = old?.get(f);
        // As in fillTarget: no copy of a symlink, nor of a file git could not read.
        if (inTree?.link || gaps?.unread(`${sub}/${f}`)) {
          await opts.history?.missed();
          continue;
        }
        if (current.has(f) && (await fsp.lstat(path.join(t.workTree, ...f.split('/'))).then((st) => st.isSymbolicLink(), () => false))) {
          await opts.history?.missed();
          continue;
        }
        if (!inTree && (!allNew || gaps?.left(`${sub}/${f}`))) {
          refuseAdd(full, opts);
          await blockHistory(full, path.join(t.workTree, ...f.split('/')), since?.at, opts);
          skippedOld++;
          continue;
        }
        let buf: Buffer | undefined;
        if (inTree) {
          buf = blobs.get(inTree.sha);
          if (!buf) {
            log(`new repo ${rel}: no blob for ${f}`);
            status.complete = false;
            continue;
          }
          if (current.has(f)) {
            const now = await fsp.readFile(path.join(t.workTree, ...f.split('/'))).catch(() => undefined);
            if (now && now.equals(buf)) continue; // unchanged by the call
          }
        }
        if (await opts.writtenMeanwhile?.(full, path.join(t.workTree, ...f.split('/')))) continue;
        // Absent from the parent's pre-call tree (or no tree to ask): the added-file guard decides. The parent tree
        // never holds files the parent's own .gitignore excluded, nor those beyond its caps; they are not new.
        const r = await writeShellBaseline(projectDir, storageDir, full, buf, path.join(t.workTree, ...f.split('/')), since?.at, opts, inTree?.mode);
        if (r === 'created') created++;
        else if (r === 'exists') status.passed?.push(full);
        else skippedOld++;
      }
      if (skippedOld > 0) log(`new repo ${rel}: ${skippedOld} file(s) older than the window (or of unknown age) not marked as added`);
    } catch (e) {
      if (e instanceof GitMissingError) throw e;
      log(`new repo ${rel}: ${(e as Error).message}`);
      status.complete = false;
    }
  }
  return created;
}

/**
 * Create baselines for files changed since a snapshot (or call window) that have none yet. Returns count created.
 * `window.tree` is the opened folder's snapshot; `window.nested` maps nested repo paths to their snapshots, whose
 * baselines are written under the opened folder as `<nested path>/<path inside the repo>`. `window.repos`/`scan` are
 * what the snapshot-time scan knew (anything else found now counts as created since). Each target fails on its own.
 * `opts.deadline`, when set, caps the whole run; `opts.skip` excludes paths. `passed` (absent when empty): the files that
 * changed since then too, but have a baseline already.
 */
export async function diffSinceSnapshot(
  projectDir: string,
  storageDir: string,
  window: Pick<CallWindow, 'tree' | 'nested' | 'repos'> & { scan?: ScanInfo; startedAt?: number },
  options: ShadowOptions = {},
): Promise<{ created: number; complete: boolean; passed?: string[] }> {
  const started = Date.now();
  const overall = Math.min(started + (options.fillBudgetMs ?? FILL_BUDGET_MS), options.deadline ?? Infinity);
  const opts: ShadowOptions = { ...options, deadline: overall, clearLockOnFailure: true, addSkips: options.addSkips ?? new Set<string>(), contentAt: window.startedAt };
  const log = opts.log ?? (() => {});
  const unsure = new Set<string>();
  opts.writtenMeanwhile = snapshotWrites(storageDir, window, opts, unsure);
  const { tree, repos, scan } = window;
  const since = scan && { ...scan, at: Math.max(scan.at, (window.startedAt ?? 0) - START_SLACK_MS) }; // for new files; `scan` itself decides which repos are new
  let created = 0;
  const passed: string[] = [];
  const status: FillStatus = { complete: true, passed };
  // Repos created since the snapshot first: their parents must exclude them, and leave their files to the new-repo
  // step, which compares them with the parent's pre-call tree.
  let found: FreshScan | undefined;
  try {
    found = await findFreshRepos(projectDir, storageDir, repos, opts, scan);
  } catch (e) {
    log(`new repo scan error: ${(e as Error).message}`);
    note(opts, 'fill-incomplete', `could not check for newly created repos: ${firstLine(e)}`);
    status.complete = false;
  }
  const fresh = found?.fresh ?? [];
  const entries = Object.entries(window.nested);
  const count = entries.length + (tree ? 1 : 0) + 1; // nested repos, the top level, then repos created since the snapshot
  let index = 0;
  for (const [rel, sha] of entries) {
    try {
      created += await fillTarget(nestedTarget(projectDir, storageDir, rel), sha, `${rel}/`, childrenOf(repos, rel), projectDir, storageDir, sliceOpts(opts, overall, index, count), status, since?.at, childrenOf(fresh, rel));
    } catch (e) {
      log(`nested fill error (${rel}): ${(e as Error).message}`);
      note(opts, 'fill-incomplete', `could not record changes in nested repo ${rel}: ${firstLine(e)}`);
      status.complete = false;
    }
    index++;
  }
  if (tree) {
    try {
      created += await fillTarget(topTarget(projectDir, storageDir), tree, '', repos, projectDir, storageDir, sliceOpts(opts, overall, index, count), status, since?.at, fresh);
    } catch (e) {
      log(`fill error: ${(e as Error).message}`);
      note(opts, 'fill-incomplete', `could not record changes in the folder: ${firstLine(e)}`);
      status.complete = false;
    }
    index++;
  }
  if (found) {
    try {
      created += await freshRepoBaselines(projectDir, storageDir, repos, found, sliceOpts(opts, overall, index, count), since, status, { tree, nested: window.nested });
    } catch (e) {
      log(`new repo scan error: ${(e as Error).message}`);
      note(opts, 'fill-incomplete', `could not check for newly created repos: ${firstLine(e)}`);
      status.complete = false;
    }
  }
  if (!options.addSkips) noteAddSkips(opts);
  if (unsure.size > 0) note(opts, 'fill-incomplete', `${unsure.size} file(s) were saved in the editor while a shell call was starting; changes the call made to them may not be shown, or Undo may bring back the text from before that save`);
  const ms = Date.now() - started;
  if (ms > SLOW_MS) log(`fill slow: ${ms} ms`);
  return { created, complete: status.complete, ...(passed.length > 0 ? { passed } : {}) };
}

/** Legacy (0.3.x turn snapshot) entry point: same as diffSinceSnapshot with the pieces passed separately. */
export async function fillBaselinesFromSnapshot(
  projectDir: string,
  storageDir: string,
  tree: string | undefined,
  options: ShadowOptions,
  nested: Record<string, string>,
  /** Every nested repo path recorded at snapshot time (also those whose snapshot failed). Anything else found at Stop counts as created mid-turn. */
  repos: string[],
  /** The snapshot-time scan's info; undefined (a 0.3.1 state) disables the new-repo guards. */
  scan?: ScanInfo,
): Promise<number> {
  return (await diffSinceSnapshot(projectDir, storageDir, { tree, nested, repos, scan }, options)).created;
}

/**
 * Repos that appeared below the folder since `knownRepos` was recorded have no snapshot of their own: write baselines
 * for their files (see freshRepoBaselines; with `trees`, files already in the parent's pre-call tree keep their old
 * content). A repo with more than `maxFiles` files is skipped and logged. Returns the count created. Self-contained:
 * rescans, never throws for one repo's failure.
 */
export async function newRepoBaselines(
  projectDir: string,
  storageDir: string,
  knownRepos: string[],
  opts: ShadowOptions,
  /** Snapshot-time scan info. Truncated: a repo missing from `knownRepos` may just have been missed, so nothing is "new". Otherwise a repo whose `.git` is older than the snapshot is not new either. */
  since?: ScanInfo,
  /** Set `complete` to false when a repo was left undone by the budget or an error. */
  status: { complete: boolean } = { complete: true },
  /** The pre-call trees (the folder's and the known nested repos'). */
  trees?: PreTrees,
): Promise<number> {
  const found = await findFreshRepos(projectDir, storageDir, knownRepos, opts, since);
  if (!found) return 0;
  const run: ShadowOptions = { ...opts, addSkips: opts.addSkips ?? new Set<string>() };
  const created = await freshRepoBaselines(projectDir, storageDir, knownRepos, found, run, since, status, trees);
  if (!opts.addSkips) noteAddSkips(run);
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

/** True when the lock file names a pid that no longer exists (a hook killed mid-way): the lock is stale at once. */
async function holderDead(lock: string): Promise<boolean> {
  try {
    const pid = Number.parseInt(await fsp.readFile(lock, 'utf8'), 10);
    if (!Number.isInteger(pid) || pid <= 0) return false; // empty file: holder is between create and write
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

async function lockStale(file: string): Promise<boolean> {
  return Date.now() - (await fsp.stat(file)).mtimeMs > LOCK_STALE_MS || (await holderDead(file));
}

/**
 * Remove a stale lock without ever removing a live one. Stealers take a short-lived `.steal` mutex (wx), re-check the
 * lock under it and only then remove it: a waiter that saw the dead pid earlier, and arrives after another stealer
 * already re-acquired, sees a live lock and leaves it alone. The lock file is never absent except by this removal, so
 * nobody can acquire in between. Returns true when the caller should retry acquiring at once.
 */
async function stealStale(lock: string): Promise<boolean> {
  const mutex = `${lock}.steal`;
  try {
    await fsp.writeFile(mutex, String(process.pid), { flag: 'wx' });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    try {
      if (Date.now() - (await fsp.stat(mutex)).mtimeMs > 10000) await fsp.rm(mutex, { force: true }); // its owner died
    } catch {
      // vanished: fine
    }
    return false; // another stealer is at work: wait and look again
  }
  try {
    if (await lockStale(lock)) await fsp.rm(lock, { force: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  } finally {
    await fsp.rm(mutex, { force: true }).catch(() => {});
  }
  return true;
}

/** A waiter renews its signal this often, so a signal that a killed waiter left behind soon looks old. */
const WAIT_SIGNAL_MS = 500;
/** A signal older than this counts as left behind. */
const WAIT_SIGNAL_FRESH_MS = 5000;

function waitSignal(storageDir: string): string {
  return path.join(storageDir, 'snapshot.lock.waiting');
}

/** True while someone waits for this folder's lock. For a holder with long work that can be stopped (Compact's git gc). */
export async function lockWanted(storageDir: string): Promise<boolean> {
  try {
    // A time in the future (the clock was set back) is no proof of a live waiter either.
    return Math.abs(Date.now() - (await fsp.stat(waitSignal(storageDir))).mtimeMs) < WAIT_SIGNAL_FRESH_MS;
  } catch {
    return false;
  }
}

/**
 * Run `fn` under an exclusive lock file (stale after 2 min) so parallel Bash calls in one turn cannot
 * both snapshot. Waits up to `waitMs` for the holder; returns undefined if the lock was not obtained.
 * While it waits it keeps `snapshot.lock.waiting` fresh (see lockWanted); a free lock and a zero wait write no signal.
 */
export async function withSnapshotLock<T>(storageDir: string, fn: () => Promise<T>, waitMs = LOCK_WAIT_MS): Promise<T | undefined> {
  const lock = path.join(storageDir, 'snapshot.lock');
  await fsp.mkdir(storageDir, { recursive: true });
  // The pid stays first (holderDead parses it); the random suffix makes the token ours alone, so a release never
  // removes a lock that someone else took after ours was stolen as stale.
  const token = `${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  const until = Date.now() + waitMs;
  let immediateRetries = 0; // capped so a lock re-created as stale each time cannot loop without a deadline
  let signalledAt = 0; // 0: no signal written
  const endSignal = () => fsp.rm(waitSignal(storageDir), { force: true }).catch(() => {}); // another waiter soon writes its own again
  for (;;) {
    try {
      await fsp.writeFile(lock, token, { flag: 'wx' });
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT' && immediateRetries < 3) {
        immediateRetries++;
        await fsp.mkdir(storageDir, { recursive: true }).catch(() => {}); // the folder was deleted since the first mkdir
        continue;
      }
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      let retryNow = false;
      try {
        if (await lockStale(lock)) retryNow = await stealStale(lock);
      } catch (err) {
        // Vanished between calls: retry at once. Anything else (EPERM / EBUSY from antivirus on Windows) waits
        // like a held lock, so it cannot spin the CPU until the hook times out.
        retryNow = (err as NodeJS.ErrnoException).code === 'ENOENT';
      }
      // Before the deadline check, so a zero wait still gets its attempt after a steal. Past the cap, fall through to the
      // deadline and wait logic.
      if (retryNow && immediateRetries < 3) {
        immediateRetries++;
        continue;
      }
      if (Date.now() > until) {
        if (signalledAt) await endSignal();
        return undefined;
      }
      if (waitMs > 0 && Date.now() - signalledAt >= WAIT_SIGNAL_MS) {
        signalledAt = Date.now();
        await fsp.writeFile(waitSignal(storageDir), token).catch(() => {}); // best effort: without it the holder only takes longer
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  if (signalledAt) await endSignal();
  try {
    return await fn();
  } finally {
    // Only our own token is removed. A transient read error (antivirus on Windows) is retried; a lock we cannot read
    // is left to go stale rather than risk removing someone else's. That blocks hooks for this folder until the lock
    // is stale (a dead pid at once; a live extension-host pid up to LOCK_STALE_MS) and nothing is logged here.
    for (let i = 0; i < 5; i++) {
      try {
        if ((await fsp.readFile(lock, 'utf8')) === token) await fsp.rm(lock, { force: true });
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') break;
        await new Promise((r) => setTimeout(r, 50));
      }
    }
  }
}
