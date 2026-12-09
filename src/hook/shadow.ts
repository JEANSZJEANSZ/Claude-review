// Shadow-git snapshot: lets the hook notice files changed by tools it cannot see ahead of time
// (Bash: sed, rm, mv, codegen). All git state lives in <storageDir>/shadow.git; the project's own
// .git, index and refs are never touched (a separate --git-dir with --work-tree is used).
import { execFile } from 'node:child_process';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { baselinePath, toRelPath } from '../shared/paths';
import { writeBaseline } from './capture';

export const MAX_FILES = 20000;
const SLOW_MS = 10000;
const REF = 'refs/heads/snap';

export interface ShadowOptions {
  log?: (message: string) => void;
  gitPath?: string;
  maxFiles?: number;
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

function git(projectDir: string, storageDir: string, args: string[], opts: ShadowOptions): Promise<Buffer> {
  const gitDir = path.join(storageDir, 'shadow.git');
  const full =
    args[0] === 'init'
      ? [...GIT_CONFIG, ...args]
      : [`--git-dir=${gitDir}`, `--work-tree=${projectDir}`, ...GIT_CONFIG, ...args];
  return new Promise((resolve, reject) => {
    execFile(
      opts.gitPath ?? 'git',
      full,
      { encoding: 'buffer', windowsHide: true, maxBuffer: 1024 * 1024 * 1024 },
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
  await fsp.writeFile(path.join(gitDir, 'HEAD'), `ref: ${REF}
`);
  // Keep the shadow dir out of its own snapshots if storage ever lives inside the project.
  const rel = toRelPath(projectDir, storageDir);
  if (rel !== undefined) {
    await fsp.mkdir(path.join(gitDir, 'info'), { recursive: true });
    await fsp.writeFile(path.join(gitDir, 'info', 'exclude'), `/${rel}/\n`);
  }
}

function countNul(buf: Buffer): number {
  let n = 0;
  for (let i = buf.indexOf(0); i !== -1; i = buf.indexOf(0, i + 1)) n++;
  return n;
}

/** Snapshot the work tree into the shadow repo. Returns the commit SHA, or undefined when off/skipped. */
export async function snapshot(
  projectDir: string,
  storageDir: string,
  opts: ShadowOptions = {},
): Promise<string | undefined> {
  const log = opts.log ?? (() => {});
  const started = Date.now();
  try {
    await ensureRepo(projectDir, storageDir, opts);
    const listing = await git(projectDir, storageDir, ['ls-files', '-z', '-o', '-c', '--exclude-standard'], opts);
    const count = countNul(listing);
    const max = opts.maxFiles ?? MAX_FILES;
    if (count > max) {
      log(`snapshot skipped: ${count} files exceeds ${max}`);
      return undefined;
    }
    await git(projectDir, storageDir, ['add', '-A'], opts);
    const tree = (await git(projectDir, storageDir, ['write-tree'], opts)).toString('utf8').trim();
    // Parentless commit moved onto one ref: only the latest snapshot stays reachable.
    const sha = (await git(projectDir, storageDir, ['commit-tree', tree, '-m', 'snap'], opts)).toString('utf8').trim();
    await git(projectDir, storageDir, ['update-ref', REF, sha], opts);
    const ms = Date.now() - started;
    if (ms > SLOW_MS) log(`snapshot slow: ${ms} ms`);
    return sha;
  } catch (e) {
    if (e instanceof GitMissingError) log('git not found; Bash tracking is off');
    else log(`snapshot error: ${(e as Error).message}`);
    return undefined;
  }
}

/** Create baselines for files changed since `sha` that have none yet. Returns count created. */
export async function fillBaselinesFromSnapshot(
  projectDir: string,
  storageDir: string,
  sha: string,
  opts: ShadowOptions = {},
): Promise<number> {
  const log = opts.log ?? (() => {});
  const started = Date.now();
  let created = 0;
  try {
    // Refresh the shadow index from the work tree so new files are seen, then compare to the snapshot.
    await git(projectDir, storageDir, ['add', '-A'], opts);
    const out = await git(
      projectDir,
      storageDir,
      ['diff', '--cached', '--name-status', '-z', '--no-renames', sha],
      opts,
    );
    const parts = out.toString('utf8').split('\0');
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const status = parts[i][0];
      const rel = parts[i + 1];
      try {
        await fsp.access(baselinePath(storageDir, rel));
        continue; // an existing baseline always wins
      } catch {
        // none yet
      }
      let buf: Buffer | undefined;
      if (status === 'M' || status === 'D' || status === 'T') {
        buf = await git(projectDir, storageDir, ['show', `${sha}:${rel}`], opts);
      } else if (status !== 'A') continue;
      if ((await writeBaseline(projectDir, storageDir, rel, buf)) === 'created') created++;
    }
  } catch (e) {
    log(`fill error: ${(e as Error).message}`);
  }
  // Unreachable older snapshots are pruned by git itself; best-effort housekeeping.
  await git(projectDir, storageDir, ['gc', '--auto', '-q'], opts).catch(() => {});
  const ms = Date.now() - started;
  if (ms > SLOW_MS) log(`fill slow: ${ms} ms`);
  return created;
}
