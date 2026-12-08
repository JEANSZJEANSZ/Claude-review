import { promises as fsp } from 'node:fs';
import { statePath } from '../shared/paths';
import type { ReviewState } from '../shared/types';

export async function writeState(storageDir: string, running: boolean): Promise<void> {
  await fsp.mkdir(storageDir, { recursive: true });
  const file = statePath(storageDir);
  const tmp = `${file}.tmp`;
  const state: ReviewState = { running, updatedAt: new Date().toISOString() };
  await fsp.writeFile(tmp, JSON.stringify(state));
  await fsp.rename(tmp, file);
}

export async function readState(storageDir: string): Promise<ReviewState> {
  try {
    const parsed = JSON.parse(await fsp.readFile(statePath(storageDir), 'utf8'));
    if (typeof parsed?.running === 'boolean') {
      return { running: parsed.running, updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '' };
    }
  } catch {
    // missing or corrupt
  }
  return { running: false, updatedAt: '' };
}

