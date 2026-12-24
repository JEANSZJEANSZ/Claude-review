import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { baselinePath, normalizeProjectDir, ownerRoot, pathEnv, readRootMarker, realDir, storageDirFor, toRelPath } from '../shared/paths';
import { isTextBuffer } from '../core/text';
import type { BaselineRecord } from '../shared/types';

export function encodeContent(
  buf: Buffer | undefined,
): Pick<BaselineRecord, 'existed' | 'isBinary' | 'encoding' | 'content'> {
  if (buf === undefined) return { existed: false, isBinary: false, encoding: 'utf8', content: '' };
  if (isTextBuffer(buf)) {
    return { existed: true, isBinary: false, encoding: 'utf8', content: buf.toString('utf8') };
  }
  return { existed: true, isBinary: true, encoding: 'base64', content: buf.toString('base64') };
}

function errCode(e: unknown): string | undefined {
  return (e as NodeJS.ErrnoException | undefined)?.code;
}

export interface Route {
  /** Folder whose review owns the file (the session folder unless a marked root is nearer or the file is outside). */
  root: string;
  relPath: string;
}

/**
 * True when `dir` is a link inside the project that the window of the marked folder did not open by this name. Such a
 * link must not hand the project's files to the folder it points to.
 */
function borrowed(projectDir: string, dir: string, env: NodeJS.ProcessEnv): boolean {
  const rel = toRelPath(projectDir, dir);
  if (pathEnv.platform === 'win32' || rel === undefined || realDir(dir) === path.join(realDir(projectDir), rel)) return false;
  const opened = readRootMarker(storageDirFor(dir, env)).projectDir;
  return !opened || normalizeProjectDir(opened) !== normalizeProjectDir(dir);
}

/** Owning root for a file: nearest marked root, else the session folder when it contains the file. */
export function routeFor(projectDir: string, filePath: string, env: NodeJS.ProcessEnv = process.env): Route | undefined {
  const abs = path.resolve(projectDir, filePath);
  let owner = ownerRoot(abs, env);
  if (owner !== undefined && borrowed(projectDir, owner, env)) owner = undefined;
  // A marked root above projectDir never steals a file projectDir contains.
  if (owner !== undefined && (toRelPath(projectDir, abs) === undefined || toRelPath(projectDir, owner) !== undefined)) {
    const relPath = toRelPath(owner, abs);
    if (relPath !== undefined) return { root: owner, relPath };
  }
  const relPath = toRelPath(projectDir, abs);
  return relPath === undefined ? undefined : { root: projectDir, relPath };
}

/** The creation-time probe leaves `.claude-review-probe-*` in the project folder if a hook is killed mid-probe; such a file is never tracked. */
export function isProbeFile(relPath: string): boolean {
  return path.basename(relPath).startsWith('.claude-review-probe-');
}

export async function captureBaseline(
  projectDir: string,
  filePath: string,
  env: NodeJS.ProcessEnv = process.env,
  sessionId?: string,
): Promise<'created' | 'exists' | 'outside'> {
  const abs = path.resolve(projectDir, filePath);
  const route = routeFor(projectDir, abs, env);
  if (!route) return 'outside';
  const { root, relPath } = route;
  if (isProbeFile(relPath)) return 'outside';
  projectDir = root;

  const storageDir = storageDirFor(projectDir, env);
  let buf: Buffer | undefined;
  let mode: number | undefined;
  try {
    buf = await fsp.readFile(abs);
    if (process.platform !== 'win32') mode = (await fsp.lstat(abs).then((st) => (st.isFile() ? st.mode & 0o777 : undefined), () => undefined));
  } catch (e) {
    if (errCode(e) !== 'ENOENT') throw e;
  }
  return writeBaseline(projectDir, storageDir, relPath, buf, sessionId, { mode });
}

/** Exclusive-create the baseline for relPath from raw bytes (undefined = file did not exist). */
export async function writeBaseline(
  projectDir: string,
  storageDir: string,
  relPath: string,
  buf: Buffer | undefined,
  sessionId?: string,
  /** See BaselineRecord. */
  extra: { contentAt?: number; mode?: number } = {},
): Promise<'created' | 'exists'> {
  if (isProbeFile(relPath)) return 'exists'; // never tracked: nothing is written
  const target = baselinePath(storageDir, relPath);
  const record: BaselineRecord = {
    version: 1,
    relPath,
    ...encodeContent(buf),
    capturedAt: new Date().toISOString(),
    ...(sessionId ? { sessionId } : {}),
    ...(extra.contentAt !== undefined ? { contentAt: extra.contentAt } : {}),
    ...(extra.mode !== undefined && buf !== undefined ? { mode: extra.mode } : {}),
  };
  const save = async (): Promise<'created' | 'exists'> => {
    await fsp.mkdir(path.dirname(target), { recursive: true });
    try {
      await fsp.writeFile(path.join(storageDir, 'project.json'), JSON.stringify({ projectDir: realDir(projectDir) }), { flag: 'wx' });
    } catch (e) {
      if (errCode(e) !== 'EEXIST') throw e;
    }
    try {
      await fsp.writeFile(target, JSON.stringify(record), { flag: 'wx' });
      return 'created';
    } catch (e) {
      if (errCode(e) === 'EEXIST') return 'exists';
      throw e;
    }
  };
  // The storage folder can be deleted (Clean Up, Disable, auto-prune) between the mkdir and the writes: start over.
  for (let i = 1; ; i++) {
    try {
      return await save();
    } catch (e) {
      if (errCode(e) !== 'ENOENT' || i >= 3) throw e;
    }
  }
}
