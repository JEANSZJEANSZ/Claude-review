import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { baselinePath, storageDirFor, toRelPath } from '../shared/paths';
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

export async function captureBaseline(
  projectDir: string,
  filePath: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<'created' | 'exists' | 'outside'> {
  const abs = path.resolve(projectDir, filePath);
  const relPath = toRelPath(projectDir, abs);
  if (relPath === undefined) return 'outside';

  const storageDir = storageDirFor(projectDir, env);
  let buf: Buffer | undefined;
  try {
    buf = await fsp.readFile(abs);
  } catch (e) {
    if (errCode(e) !== 'ENOENT') throw e;
  }
  return writeBaseline(projectDir, storageDir, relPath, buf);
}

/** Exclusive-create the baseline for relPath from raw bytes (undefined = file did not exist). */
export async function writeBaseline(
  projectDir: string,
  storageDir: string,
  relPath: string,
  buf: Buffer | undefined,
): Promise<'created' | 'exists'> {
  const target = baselinePath(storageDir, relPath);
  await fsp.mkdir(path.dirname(target), { recursive: true });
  try {
    await fsp.writeFile(path.join(storageDir, 'project.json'), JSON.stringify({ projectDir }), { flag: 'wx' });
  } catch (e) {
    if (errCode(e) !== 'EEXIST') throw e;
  }
  const record: BaselineRecord = {
    version: 1,
    relPath,
    ...encodeContent(buf),
    capturedAt: new Date().toISOString(),
  };
  try {
    await fsp.writeFile(target, JSON.stringify(record), { flag: 'wx' });
    return 'created';
  } catch (e) {
    if (errCode(e) === 'EEXIST') return 'exists';
    throw e;
  }
}
