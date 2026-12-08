import { promises as fsp } from 'node:fs';
import { statePath } from '../shared/paths';
import { retryTransient } from '../shared/retry';
import type { ReviewState } from '../shared/types';

export async function writeState(storageDir: string, running: boolean): Promise<void> {
  await fsp.mkdir(storageDir, { recursive: true });
  const file = statePath(storageDir);
  const tmp = `${file}.tmp`;
  const state: ReviewState = { running, updatedAt: new Date().toISOString() };
  await retryTransient(() => fsp.writeFile(tmp, JSON.stringify(state)));
  // The extension may be reading state.json; Windows then fails the rename with EPERM.
  await retryTransient(() => fsp.rename(tmp, file));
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

