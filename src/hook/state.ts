import crypto from 'node:crypto';
import { promises as fsp } from 'node:fs';
import { statePath } from '../shared/paths';
import { retryTransient } from '../shared/retry';
import type { CallWindow, ReviewState } from '../shared/types';

/** Serialise `state` (empty collections dropped) to state.json through a uniquely named temp file, so concurrent writers never share one. */
async function persist(storageDir: string, input: Partial<ReviewState> & { running: boolean }): Promise<void> {
  await fsp.mkdir(storageDir, { recursive: true });
  const file = statePath(storageDir);
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const state: ReviewState = { running: input.running, updatedAt: new Date().toISOString() };
  if (input.turnStartedAt) state.turnStartedAt = input.turnStartedAt;
  if (input.snapshot) state.snapshot = input.snapshot;
  if (input.nestedSnapshots && Object.keys(input.nestedSnapshots).length > 0) state.nestedSnapshots = input.nestedSnapshots;
  if (input.nestedRepos) state.nestedRepos = input.nestedRepos; // an explicit empty list means "scanned, none"; undefined means a 0.3.1 state
  if (input.nestedScan) state.nestedScan = input.nestedScan;
  if (input.calls && Object.keys(input.calls).length > 0) state.calls = input.calls;
  if (input.linked && input.linked.length > 0) state.linked = input.linked;
  if (input.lockedBy) state.lockedBy = input.lockedBy;
  try {
    await retryTransient(() => fsp.writeFile(tmp, JSON.stringify(state)));
    // The extension may be reading state.json; Windows then fails the rename with EPERM.
    await retryTransient(() => fsp.rename(tmp, statePath(storageDir)));
  } catch (e) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

/**
 * Replace the whole state: a field absent from `state` is dropped (UserPromptSubmit and unlock behaviour).
 * The positional form is the legacy one, kept for tests; production code passes an object.
 */
export async function writeState(storageDir: string, state: Partial<ReviewState> & { running: boolean }): Promise<void>;
export async function writeState(storageDir: string, running: boolean, snapshot?: string, linked?: string[], lockedBy?: string, nestedSnapshots?: Record<string, string>, nestedRepos?: string[], nestedScan?: { truncated: boolean; at: number }, calls?: Record<string, CallWindow>): Promise<void>;
export async function writeState(storageDir: string, a: boolean | (Partial<ReviewState> & { running: boolean }), snapshot?: string, linked?: string[], lockedBy?: string, nestedSnapshots?: Record<string, string>, nestedRepos?: string[], nestedScan?: { truncated: boolean; at: number }, calls?: Record<string, CallWindow>): Promise<void> {
  if (typeof a === 'boolean') return persist(storageDir, { running: a, snapshot, linked, lockedBy, nestedSnapshots, nestedRepos, nestedScan, calls });
  // Unlocking keeps the turn's start; only a new turn (running: true) sets its own.
  if (!a.running && a.turnStartedAt === undefined) return persist(storageDir, { ...a, turnStartedAt: (await readState(storageDir)).turnStartedAt });
  return persist(storageDir, a);
}

/**
 * Read, mutate, write. Call ONLY while holding that folder's snapshot lock (withSnapshotLock), otherwise a concurrent
 * hook's update is lost. `fn` mutates the state it is given (or returns a replacement); returning `false` skips the write.
 */
export async function updateState(storageDir: string, fn: (state: ReviewState) => ReviewState | void | false): Promise<void> {
  const cur = await readState(storageDir);
  const res = fn(cur);
  if (res === false) return;
  await persist(storageDir, res ?? cur);
}

export async function readState(storageDir: string): Promise<ReviewState> {
  try {
    const parsed = JSON.parse(await fsp.readFile(statePath(storageDir), 'utf8'));
    if (typeof parsed?.running === 'boolean') {
      const state: ReviewState = {
        running: parsed.running,
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
      };
      if (typeof parsed.turnStartedAt === 'number' && Number.isFinite(parsed.turnStartedAt) && parsed.turnStartedAt > 0) state.turnStartedAt = parsed.turnStartedAt;
      if (typeof parsed.snapshot === 'string' && parsed.snapshot) state.snapshot = parsed.snapshot;
      if (typeof parsed.lockedBy === 'string' && parsed.lockedBy) state.lockedBy = parsed.lockedBy;
      if (parsed.nestedSnapshots && typeof parsed.nestedSnapshots === 'object' && !Array.isArray(parsed.nestedSnapshots)) {
        const nested: Record<string, string> = {};
        for (const [k, v] of Object.entries(parsed.nestedSnapshots)) if (k && typeof v === 'string' && v) nested[k] = v;
        if (Object.keys(nested).length > 0) state.nestedSnapshots = nested;
      }
      if (Array.isArray(parsed.nestedRepos)) {
        const repos = parsed.nestedRepos.filter((d: unknown): d is string => typeof d === 'string' && d.length > 0);
        state.nestedRepos = repos;
      }
      const sc = parsed.nestedScan;
      if (sc && typeof sc.truncated === 'boolean' && typeof sc.at === 'number') state.nestedScan = { truncated: sc.truncated, at: sc.at };
      if (parsed.calls && typeof parsed.calls === 'object' && !Array.isArray(parsed.calls)) {
        const calls: Record<string, CallWindow> = {};
        for (const [k, w] of Object.entries<any>(parsed.calls)) {
          if (!k || !w || typeof w !== 'object' || typeof w.startedAt !== 'number') continue;
          const nested: Record<string, string> = {};
          if (w.nested && typeof w.nested === 'object') for (const [nk, nv] of Object.entries(w.nested)) if (nk && typeof nv === 'string' && nv) nested[nk] = nv;
          const sc = w.scan;
          calls[k] = {
            ...(typeof w.tree === 'string' && w.tree ? { tree: w.tree } : {}),
            nested,
            repos: Array.isArray(w.repos) ? w.repos.filter((d: unknown): d is string => typeof d === 'string' && d.length > 0) : [],
            scan: sc && typeof sc.truncated === 'boolean' && typeof sc.at === 'number' ? { truncated: sc.truncated, at: sc.at } : { truncated: false, at: w.startedAt },
            startedAt: w.startedAt,
            background: w.background === true,
          };
        }
        if (Object.keys(calls).length > 0) state.calls = calls;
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

