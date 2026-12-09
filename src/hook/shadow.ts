// Shadow-git snapshot: lets the hook notice files changed by tools it cannot see ahead of time
// (Bash: sed, rm, mv, codegen). All git state lives in <storageDir>/shadow.git; the project's own
// .git, index and refs are never touched (a separate --git-dir with --work-tree is used, and every
// inherited GIT_* variable is dropped from the child environment).
import { execFile, spawn } from 'node:child_process';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { baselinePath, toRelPath } from '../shared/paths';
import { writeBaseline } from './capture';

export const MAX_FILES = 20000;
export const SKIP_TTL_MS = 60 * 60 * 1000;
export const FILL_BUDGET_MS = 30000;
const SLOW_MS = 10000;
const GIT_TIMEOUT_MS = 25000;
const STALE_LOCK_MS = 5 * 60 * 1000;
const GC_INTERVAL_MS = 24 * 60 * 60 * 1000;

export interface ShadowOptions {
  /** Called synchronously; the caller is responsible for flushing before the process exits. */
  log?: (message: string) => void;
  gitPath?: string;
  maxFiles?: number;
  /** Wall-clock budget for fillBaselinesFromSnapshot (default 30 s). */
  fillBudgetMs?: number;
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

function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.toUpperCase().startsWith('GIT_')) env[k] = v;
  return env;
}

function gitArgs(projectDir: string, storageDir: string, args: string[]): string[] {
  const gitDir = path.join(storageDir, 'shadow.git');
  return args[0] === 'init'
    ? [...GIT_CONFIG, ...args]
    : [`--git-dir=${gitDir}`, `--work-tree=${projectDir}`, ...GIT_CONFIG, ...args];
}

function git(projectDir: string, storageDir: string, args: string[], opts: ShadowOptions): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile(
      opts.gitPath ?? 'git',
      gitArgs(projectDir, storageDir, args),
      { encoding: 'buffer', windowsHide: true, maxBuffer: 1024 * 1024 * 1024, env: cleanEnv(), timeout: GIT_TIMEOUT_MS },
      (err, stdout, stderr) => {
        if (!err) return resolve(stdout);
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return reject(new GitMissingError('git not found'));
        reject(new Error(`git ${args[0]} failed: ${stderr.toString('utf8').trim() || err.message}`));
      },
    );
  });
}

async function ensureRepo(projectDir: string, storageDir: string, opts: ShadowOptions): Promise<void> {
  const gitDir = path.join(storageDir, 'shadow.git');
  try {
    await fsp.access(path.join(gitDir, 'HEAD'));
    return;
  } catch {
    // first use
  }
  await fsp.mkdir(storageDir, { recursive: true });
  await git(projectDir, storageDir, ['init', '--bare', '-q', '--template=', gitDir], opts);
  // Keep the shadow dir out of its own snapshots if storage ever lives inside the project.
  const rel = toRelPath(projectDir, storageDir);
  if (rel !== undefined) {
    await fsp.mkdir(path.join(gitDir, 'info'), { recursive: true });
    await fsp.writeFile(path.join(gitDir, 'info', 'exclude'), `/${rel}/\n`);
  }
}

/** A killed hook can leave index.lock behind, which would break every later snapshot. */
async function clearStaleLock(storageDir: string): Promise<void> {
  const lock = path.join(storageDir, 'shadow.git', 'index.lock');
  try {
    const st = await fsp.stat(lock);
    if (Date.now() - st.mtimeMs > STALE_LOCK_MS) await fsp.rm(lock, { force: true });
  } catch {
    // no lock
  }
}

// `add -A` exits non-zero ("'sub/' does not have a commit checked out") for a nested repo without
// a commit; with --ignore-errors everything else is still staged, so that error alone is tolerated.
const NESTED_REPO_ERR = /does not have a commit checked out|unable to index file|adding files failed/;
async function addAll(projectDir: string, storageDir: string, opts: ShadowOptions): Promise<void> {
  try {
    await git(projectDir, storageDir, ['add', '-A', '--ignore-errors'], opts);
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

/**
 * Snapshot the work tree into the shadow repo. Returns the snapshot tree SHA (usable directly with
 * `diff --cached`), or undefined when git is missing, the project is too big, or an error occurred.
 * A missing git or an oversized project is logged once and then skipped for an hour.
 */
export async function snapshot(
  projectDir: string,
  storageDir: string,
  opts: ShadowOptions = {},
): Promise<string | undefined> {
  const log = opts.log ?? (() => {});
  const started = Date.now();
  if (await skipActive(storageDir)) return undefined;
  try {
    await clearStaleLock(storageDir);
    await ensureRepo(projectDir, storageDir, opts);
    const listing = await git(projectDir, storageDir, ['ls-files', '-z', '-o', '-c', '--exclude-standard'], opts);
    const count = countNul(listing);
    const max = opts.maxFiles ?? MAX_FILES;
    if (count > max) {
      log(`snapshot skipped: ${count} files exceeds ${max}; Bash tracking off for 1 h`);
      await setSkip(storageDir, 'too-many-files');
      return undefined;
    }
    await addAll(projectDir, storageDir, opts);
    const tree = (await git(projectDir, storageDir, ['write-tree'], opts)).toString('utf8').trim();
    const ms = Date.now() - started;
    if (ms > SLOW_MS) log(`snapshot slow: ${ms} ms`);
    return tree;
  } catch (e) {
    if (e instanceof GitMissingError) {
      log('git not found; Bash tracking is off for 1 h');
      await setSkip(storageDir, 'git-missing');
    } else log(`snapshot error: ${(e as Error).message}`);
    return undefined;
  }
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

/** Read blobs through one `git cat-file --batch` process; returns sha -> bytes (missing ones omitted). */
async function readBlobs(
  projectDir: string,
  storageDir: string,
  shas: string[],
  deadline: number,
  opts: ShadowOptions,
): Promise<Map<string, Buffer>> {
  const result = new Map<string, Buffer>();
  if (shas.length === 0) return result;
  return new Promise((resolve) => {
    const child = spawn(opts.gitPath ?? 'git', gitArgs(projectDir, storageDir, ['cat-file', '--batch']), {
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
      // Parse whatever complete objects arrived (also after a timeout).
      const buf = Buffer.concat(chunks);
      let pos = 0;
      for (const sha of shas) {
        const nl = buf.indexOf(10, pos);
        if (nl < 0) break;
        const header = buf.toString('utf8', pos, nl).split(' ');
        if (header[1] === 'missing') {
          pos = nl + 1;
          continue;
        }
        const size = Number(header[2]);
        if (!Number.isFinite(size) || buf.length < nl + 1 + size) break;
        result.set(sha, buf.subarray(nl + 1, nl + 1 + size));
        pos = nl + 1 + size + 1;
      }
      resolve(result);
    };
    const timer = setTimeout(() => {
      opts.log?.('fill budget exceeded while reading blobs');
      finish();
    }, Math.max(1000, deadline - Date.now()));
    child.on('error', finish);
    child.stdout.on('data', (c: Buffer) => chunks.push(c));
    child.stdout.on('end', finish);
    child.stdin.on('error', () => {});
    child.stdin.end(shas.map((s) => `${s}\n`).join(''));
  });
}

/** Create baselines for files changed since `tree` that have none yet. Returns count created. */
export async function fillBaselinesFromSnapshot(
  projectDir: string,
  storageDir: string,
  tree: string,
  opts: ShadowOptions = {},
): Promise<number> {
  const log = opts.log ?? (() => {});
  const started = Date.now();
  const deadline = started + (opts.fillBudgetMs ?? FILL_BUDGET_MS);
  let created = 0;
  try {
    await clearStaleLock(storageDir);
    // Refresh the shadow index from the work tree so new files are seen, then compare to the snapshot.
    await addAll(projectDir, storageDir, opts);
    const out = await git(projectDir, storageDir, ['diff', '--cached', '--raw', '-z', '--no-renames', tree], opts);
    const entries = parseRaw(out).filter((e) => {
      // 160000 = gitlink (nested repo), 040000 = directory: never baselines.
      const modes = [e.oldMode, e.newMode];
      return !modes.includes('160000') && !modes.includes('040000');
    });
    const todo: RawEntry[] = [];
    for (const e of entries) {
      try {
        await fsp.access(baselinePath(storageDir, e.rel));
        continue; // an existing baseline always wins
      } catch {
        todo.push(e);
      }
    }
    const blobs = await readBlobs(
      projectDir,
      storageDir,
      [...new Set(todo.filter((e) => e.status !== 'A').map((e) => e.oldSha))],
      deadline,
      opts,
    );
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
            log(`fill: no blob for ${e.rel}`);
            continue;
          }
        } else continue;
        if ((await writeBaseline(projectDir, storageDir, e.rel, buf)) === 'created') created++;
      } catch (err) {
        log(`fill: ${e.rel}: ${(err as Error).message}`);
      }
    }
  } catch (e) {
    log(`fill error: ${(e as Error).message}`);
  }
  await maybeGc(projectDir, storageDir, opts);
  const ms = Date.now() - started;
  if (ms > SLOW_MS) log(`fill slow: ${ms} ms`);
  return created;
}

/** `gc --auto` at most once per 24 h; also prunes the older snapshots, which nothing references. */
async function maybeGc(projectDir: string, storageDir: string, opts: ShadowOptions): Promise<void> {
  const stamp = path.join(storageDir, 'shadow-gc.stamp');
  try {
    const st = await fsp.stat(stamp);
    if (Date.now() - st.mtimeMs < GC_INTERVAL_MS) return;
  } catch {
    // never ran
  }
  try {
    await fsp.writeFile(stamp, String(Date.now()));
    await git(projectDir, storageDir, ['gc', '--auto', '-q'], opts);
  } catch {
    // best effort
  }
}
