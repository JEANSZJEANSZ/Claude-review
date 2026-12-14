import { promises as fsp } from 'node:fs';
import { statePath } from '../shared/paths';
import { retryTransient } from '../shared/retry';
import type { ReviewState } from '../shared/types';

export async function writeState(storageDir: string, running: boolean, snapshot?: string, linked?: string[], lockedBy?: string, nestedSnapshots?: Record<string, string>, nestedRepos?: string[]): Promise<void> {
  await fsp.mkdir(storageDir, { recursive: true });
  const file = statePath(storageDir);
  const tmp = `${file}.tmp`;
  const state: ReviewState = { running, updatedAt: new Date().toISOString() };
  if (snapshot) state.snapshot = snapshot;
  if (nestedSnapshots && Object.keys(nestedSnapshots).length > 0) state.nestedSnapshots = nestedSnapshots;
  if (nestedRepos && nestedRepos.length > 0) state.nestedRepos = nestedRepos;
  if (linked && linked.length > 0) state.linked = linked;
  if (lockedBy) state.lockedBy = lockedBy;
  await retryTransient(() => fsp.writeFile(tmp, JSON.stringify(state)));
  // The extension may be reading state.json; Windows then fails the rename with EPERM.
  await retryTransient(() => fsp.rename(tmp, file));
}

export async function readState(storageDir: string): Promise<ReviewState> {
  try {
    const parsed = JSON.parse(await fsp.readFile(statePath(storageDir), 'utf8'));
    if (typeof parsed?.running === 'boolean') {
      const state: ReviewState = {
        running: parsed.running,
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
      };
      if (typeof parsed.snapshot === 'string' && parsed.snapshot) state.snapshot = parsed.snapshot;
      if (typeof parsed.lockedBy === 'string' && parsed.lockedBy) state.lockedBy = parsed.lockedBy;
      if (parsed.nestedSnapshots && typeof parsed.nestedSnapshots === 'object' && !Array.isArray(parsed.nestedSnapshots)) {
        const nested: Record<string, string> = {};
        for (const [k, v] of Object.entries(parsed.nestedSnapshots)) if (k && typeof v === 'string' && v) nested[k] = v;
        if (Object.keys(nested).length > 0) state.nestedSnapshots = nested;
      }
      if (Array.isArray(parsed.nestedRepos)) {
        const repos = parsed.nestedRepos.filter((d: unknown): d is string => typeof d === 'string' && d.length > 0);
        if (repos.length > 0) state.nestedRepos = repos;
      }
      if (Array.isArray(parsed.linked)) {
        const linked = parsed.linked.filter((d: unknown): d is string => typeof d === 'string' && d.length > 0);
        if (linked.length > 0) state.linked = linked;
      }
      return state;
    }
  } catch {
    // missing or corrupt
  }
  return { running: false, updatedAt: '' };
}

