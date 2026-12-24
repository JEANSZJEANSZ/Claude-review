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

const spelledId = (dir: string): string => sha1Hex(normalizeProjectDir(dir)).slice(0, 16);

export function projectId(projectDir: string): string {
  return spelledId(realDir(projectDir));
}

export function storageDirFor(projectDir: string, env: NodeJS.ProcessEnv = process.env): string {
  const root = storageRoot(env);
  const id = projectId(projectDir);
  return path.join(root, pathEnv.platform === 'win32' ? id : storageName(root, id));
}

const ID_RE = /^[0-9a-f]{16}$/;
/** `<root>/links/<id>` names the older storage folder that serves the project with this id. */
const LINKS_DIR = 'links';
const oldFolders = new Map<string, Map<string, string[]>>();

function projectDirIn(storageDir: string): string | undefined {
  for (const name of ['project.json', 'root.json']) {
    try {
      const p: unknown = JSON.parse(readFileSync(path.join(storageDir, name), 'utf8'))?.projectDir;
      if (typeof p === 'string' && p) return p;
    } catch {
      // missing or damaged
    }
  }
  return undefined;
}

/**
 * The storage folders that an older version named after a link, by the id of the real project. Such a folder is named
 * after the very path it records. A folder with a real name is never one, even when the path in it is a link: that link
 * can point to another project by now. Read once per process: only older versions make such folders.
 */
function oldFoldersIn(root: string): Map<string, string[]> {
  let found = oldFolders.get(root);
  if (found) return found;
  found = new Map();
  let names: string[] = [];
  try {
    names = readdirSync(root).filter((n) => ID_RE.test(n)).sort();
  } catch {
    return found; // no storage yet: look again next time
  }
  for (const name of names) {
    const dir = projectDirIn(path.join(root, name));
    if (!dir || spelledId(dir) !== name) continue;
    const id = projectId(dir);
    if (id !== name) found.set(id, [...(found.get(id) ?? []), name]);
  }
  oldFolders.set(root, found);
  return found;
}

function readLink(root: string, id: string): string | undefined {
  try {
    const name = readFileSync(path.join(root, LINKS_DIR, id), 'utf8').trim();
    return ID_RE.test(name) && existsSync(path.join(root, name)) ? name : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a storage folder holds changes to review or history, and when they were last written. */
function dataIn(storageDir: string): { pending: boolean; at: number } | undefined {
  let pending = false;
  let at = -1;
  for (const sub of ['baselines', 'history']) {
    try {
      const dir = path.join(storageDir, sub);
      if (!readdirSync(dir).some((n) => sub === 'history' || n.endsWith('.json'))) continue;
      pending ||= sub === 'baselines';
      at = Math.max(at, statSync(dir).mtimeMs);
    } catch {
      // not there
    }
  }
  return at < 0 ? undefined : { pending, at };
}

/**
 * Which folder holds the data of the project with id `id`. It depends only on what is on disk, never on the spelling the
 * caller used, so the hook and the extension come to the same answer. The first answer that picks between folders is
 * written down, because later changes (the last Keep, a newer copy) must not move it. Nothing is moved or deleted.
 */
function storageName(root: string, id: string): string {
  const linked = readLink(root, id);
  if (linked) return linked;
  const old = (oldFoldersIn(root).get(id) ?? []).filter((n) => dataIn(path.join(root, n)));
  if (old.length === 0) return id;
  const ranked = [id, ...old]
    .flatMap((name) => {
      const data = dataIn(path.join(root, name));
      return data ? [{ name, ...data }] : [];
    })
    // Changes to review first, then the newest; the order of the list settles a tie.
    .sort((a, b) => Number(b.pending) - Number(a.pending) || b.at - a.at);
  const best = ranked[0]?.name ?? id;
  const file = path.join(root, LINKS_DIR, id);
  try {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    try {
      writeFileSync(file, best, { flag: 'wx' });
    } catch {
      const first = readLink(root, id); // another process was first: its answer counts
      if (first) return first;
      unlinkSync(file); // it names a folder that is gone
      writeFileSync(file, best, { flag: 'wx' });
    }
  } catch {
    // cannot be written down: the same answer is worked out again next time
  }
  return best;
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
