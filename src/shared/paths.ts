import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const isWin = process.platform === 'win32';

export function storageRoot(env: NodeJS.ProcessEnv = process.env): string {
  return env.CLAUDE_REVIEW_HOME ?? path.join(os.homedir(), '.claude-review');
}

export function normalizeProjectDir(dir: string): string {
  let p = path.resolve(dir).replace(/\\/g, '/');
  if (p.length > 1 && p.endsWith('/') && path.parse(p).root !== p) {
    p = p.replace(/\/+$/, '');
  }
  return isWin ? p.toLowerCase() : p;
}

function sha1Hex(input: string): string {
  return createHash('sha1').update(input).digest('hex');
}

/** The system and the call that resolves links. Tests replace them. */
export const pathEnv = { platform: process.platform as NodeJS.Platform, realpath: (p: string): string => realpathSync(p) };

/**
 * The folder with the links on the way to it resolved (Linux and macOS only), so that VS Code and Claude Code mean the
 * same project when one of them uses a link. What does not exist yet keeps its name below the last folder that does.
 */
export function realDir(dir: string): string {
  const abs = path.resolve(dir);
  if (pathEnv.platform === 'win32') return abs;
  try {
    return pathEnv.realpath(abs);
  } catch {
    const parent = path.dirname(abs);
    return parent === abs ? abs : path.join(realDir(parent), path.basename(abs));
  }
}

/** Whether two spellings name the same folder. */
export function sameDir(a: string, b: string): boolean {
  return normalizeProjectDir(realDir(a)) === normalizeProjectDir(realDir(b));
}

/**
 * Named by the real folder. Up to 0.8.0 it was named by the path as given, also when that went through a link. Such a
 * folder is not searched for: whether its path was a link at that time cannot be known, and a wrong guess would hand one
 * project the saved copies of another.
 */
export function projectId(projectDir: string): string {
  return sha1Hex(normalizeProjectDir(realDir(projectDir))).slice(0, 16);
}

export function storageDirFor(projectDir: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.join(storageRoot(env), projectId(projectDir));
}

/** What protectStorage needs from the file system. */
export interface ModeFs {
  lstat(p: string): { isDirectory(): boolean; mode: number };
  mkdir(p: string, mode: number): void;
  chmod(p: string, mode: number): void;
}

const modeFs: ModeFs = {
  lstat: (p) => lstatSync(p),
  mkdir: (p, mode) => void mkdirSync(p, { recursive: true, mode }),
  chmod: (p, mode) => chmodSync(p, mode),
};

/**
 * The saved copies can hold secrets (.env files), so on Linux and macOS only the owner may open the storage root and the
 * folders in it. `create` makes the missing ones that way. Folders outside the root and links are left alone.
 * Returns what failed, for the log; never throws.
 */
export function protectStorage(root: string, dirs: readonly string[], opts: { create?: boolean; fs?: ModeFs } = {}): string[] {
  if (pathEnv.platform === 'win32') return [];
  const ops = opts.fs ?? modeFs;
  const failed: string[] = [];
  const inside = dirs.filter((d) => path.dirname(path.resolve(d)) === path.resolve(root));
  for (const dir of [root, ...inside]) {
    try {
      let st: ReturnType<ModeFs['lstat']>;
      try {
        st = ops.lstat(dir);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
        if (opts.create) ops.mkdir(dir, 0o700);
        continue;
      }
      if (st.isDirectory() && (st.mode & 0o077) !== 0) ops.chmod(dir, 0o700);
    } catch (e) {
      failed.push(`cannot make ${dir} private: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`);
    }
  }
  return failed;
}

export interface RootMarker {
  projectDir?: string;
  /** Extension-host pid -> the folders open in that window. Old-format markers have none. */
  owners: Record<string, string[]>;
}

export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** root.json of a storage dir, written by the extension: { projectDir, owners: { pid: { siblings } } }. */
export function readRootMarker(storageDir: string): RootMarker {
  try {
    const j = JSON.parse(readFileSync(path.join(storageDir, 'root.json'), 'utf8'));
    const owners: Record<string, string[]> = {};
    if (j?.owners && typeof j.owners === 'object') {
      for (const [pid, v] of Object.entries(j.owners as Record<string, { siblings?: unknown }>)) {
        const sib = Array.isArray(v?.siblings) ? v.siblings.filter((s): s is string => typeof s === 'string' && s.length > 0) : [];
        owners[pid] = sib;
      }
    }
    return { projectDir: typeof j?.projectDir === 'string' && j.projectDir ? j.projectDir : undefined, owners };
  } catch {
    return { owners: {} };
  }
}

/** The marker if some owning window is still alive: projectDir plus the union of live owners' siblings. */
export function liveRoot(storageDir: string): { projectDir: string; siblings: string[] } | undefined {
  const m = readRootMarker(storageDir);
  if (!m.projectDir) return undefined;
  const live = Object.entries(m.owners).filter(([pid]) => pidAlive(Number(pid)));
  if (live.length === 0) return undefined;
  return { projectDir: m.projectDir, siblings: [...new Set(live.flatMap(([, s]) => s))] };
}

/**
 * Nearest ancestor folder of filePath that a live VS Code window marked as a review root
 * (its storage dir holds a live root.json). Undefined when no ancestor is marked.
 */
export function ownerRoot(filePath: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  let dir = path.dirname(path.resolve(filePath));
  for (;;) {
    const sd = storageDirFor(dir, env);
    if (existsSync(path.join(sd, 'root.json')) && liveRoot(sd)) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/**
 * Forward-slash path of filePath relative to projectDir, original case kept.
 * Returns undefined when filePath is outside projectDir (segment-boundary aware).
 */
export function toRelPath(projectDir: string, filePath: string): string | undefined {
  const file = path.resolve(filePath);
  const spelled = below(path.resolve(projectDir), file);
  if (spelled !== undefined || pathEnv.platform === 'win32') return spelled;
  // One of the two may go through a link. Only the way to the project is resolved, never a link inside it: take the
  // highest folder above the file that is the project.
  const project = realDir(projectDir);
  let found = below(project, file);
  if (found !== undefined) return found;
  for (let dir = path.dirname(file); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    if (realDir(dir) === project) found = below(dir, file);
  }
  return found;
}

function below(dir: string, file: string): string | undefined {
  const rel = path.relative(dir, file);
  if (rel === '' || path.isAbsolute(rel)) return undefined;
  if (rel === '..' || rel.startsWith(`..${path.sep}`)) return undefined;
  return rel.split(path.sep).join('/');
}

export function fileId(relPath: string): string {
  return sha1Hex(isWin ? relPath.toLowerCase() : relPath);
}

export function baselinePath(storageDir: string, relPath: string): string {
  return path.join(storageDir, 'baselines', `${fileId(relPath)}.json`);
}

export function statePath(storageDir: string): string {
  return path.join(storageDir, 'state.json');
}
