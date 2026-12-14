import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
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

export function projectId(projectDir: string): string {
  return sha1Hex(normalizeProjectDir(projectDir)).slice(0, 16);
}

export function storageDirFor(projectDir: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.join(storageRoot(env), projectId(projectDir));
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
  const rel = path.relative(path.resolve(projectDir), path.resolve(filePath));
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
