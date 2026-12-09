import { createHash } from 'node:crypto';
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
