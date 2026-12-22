import crypto from 'node:crypto';
import { promises as fsp } from 'node:fs';
import { statePath } from '../shared/paths';
import { retryTransient } from '../shared/retry';
import type { CallWindow, ReviewState, TurnEntry } from '../shared/types';

/** The valid entries of a parsed `turns` object; undefined when there are none. `startedAt` 0 means an unknown start. */
function readTurns(raw: unknown): Record<string, TurnEntry> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const time = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
  const turns: Record<string, TurnEntry> = {};
  for (const [id, t] of Object.entries<any>(raw)) {
    if (!id || !t || typeof t !== 'object' || !time(t.startedAt)) continue;
    const linked = Array.isArray(t.linked) ? t.linked.filter((d: unknown): d is string => typeof d === 'string' && d.length > 0) : [];
    turns[id] = {
      startedAt: t.startedAt,
      seenAt: time(t.seenAt) ? t.seenAt : t.startedAt,
      open: t.open === true,
      ...(time(t.unfinishedSince) ? { unfinishedSince: t.unfinishedSince } : {}),
      ...(t.unreported === true ? { unreported: true } : {}),
      ...(typeof t.prompt === 'string' && t.prompt ? { prompt: t.prompt } : {}),
      ...(time(t.historyAt) ? { historyAt: t.historyAt } : {}),
      ...(linked.length > 0 ? { linked } : {}),
    };
  }
  return Object.keys(turns).length > 0 ? turns : undefined;
}

/** Serialise `state` (empty collections dropped) to state.json through a uniquely named temp file, so concurrent writers never share one. */
async function persist(storageDir: string, input: Partial<ReviewState> & { running: boolean }): Promise<void> {
  await fsp.mkdir(storageDir, { recursive: true });
  const file = statePath(storageDir);
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const state: ReviewState = { running: input.running, updatedAt: new Date().toISOString() };
  if (input.turnStartedAt) state.turnStartedAt = input.turnStartedAt;
  if (input.running && typeof input.unfinishedSince === 'number' && input.unfinishedSince >= 0) state.unfinishedSince = input.unfinishedSince; // only while running: any unlock drops it (each turn entry keeps its own)
  if (input.turns && Object.keys(input.turns).length > 0) state.turns = input.turns;
  if (input.snapshot) state.snapshot = input.snapshot;
  if (input.nestedSnapshots && Object.keys(input.nestedSnapshots).length > 0) state.nestedSnapshots = input.nestedSnapshots;
  if (input.nestedRepos) state.nestedRepos = input.nestedRepos; // an explicit empty list means "scanned, none"; undefined means a 0.3.1 state
  if (input.nestedScan) state.nestedScan = input.nestedScan;
  if (input.calls && Object.keys(input.calls).length > 0) state.calls = input.calls;
  if (input.linked && input.linked.length > 0) state.linked = input.linked;
  if (input.lockedBy) state.lockedBy = input.lockedBy;
  if (input.prevTurn && input.prevTurn.linked.length > 0) state.prevTurn = input.prevTurn;
  if (input.carry && input.carry.linked.length > 0) state.carry = input.carry;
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
  // Unlocking keeps the turn's start and the last turn's auto-keep record; only a new turn (running: true) drops them.
  if (!a.running && (a.turnStartedAt === undefined || a.prevTurn === undefined || a.carry === undefined)) {
    const cur = await readState(storageDir);
    return persist(storageDir, { ...a, turnStartedAt: a.turnStartedAt ?? cur.turnStartedAt, prevTurn: a.prevTurn ?? cur.prevTurn, carry: a.carry ?? cur.carry });
  }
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
      if (typeof parsed.unfinishedSince === 'number' && Number.isFinite(parsed.unfinishedSince) && parsed.unfinishedSince >= 0) state.unfinishedSince = parsed.unfinishedSince;
      const turns = readTurns(parsed.turns);
      if (turns) state.turns = turns;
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
            ...(typeof w.sessionId === 'string' && w.sessionId ? { sessionId: w.sessionId } : {}),
          };
        }
        if (Object.keys(calls).length > 0) state.calls = calls;
      }
      if (Array.isArray(parsed.linked)) {
        const linked = parsed.linked.filter((d: unknown): d is string => typeof d === 'string' && d.length > 0);
        if (linked.length > 0) state.linked = linked;
      }
      const pt = parsed.prevTurn;
      if (pt && Array.isArray(pt.linked) && typeof pt.startedAt === 'number' && typeof pt.endedAt === 'number' && Number.isFinite(pt.startedAt) && Number.isFinite(pt.endedAt)) {
        const linked = pt.linked.filter((d: unknown): d is string => typeof d === 'string' && d.length > 0);
        if (linked.length > 0) {
          state.prevTurn = { linked, startedAt: pt.startedAt, endedAt: pt.endedAt };
          if (pt.starts && typeof pt.starts === 'object' && !Array.isArray(pt.starts)) {
            const starts: Record<string, number> = {};
            for (const [k, v] of Object.entries(pt.starts)) if (k && typeof v === 'number' && Number.isFinite(v)) starts[k] = v;
            if (Object.keys(starts).length > 0) state.prevTurn.starts = starts;
          }
        }
      }
      const ca = parsed.carry;
      if (ca && Array.isArray(ca.linked) && typeof ca.startedAt === 'number' && Number.isFinite(ca.startedAt)) {
        const linked = ca.linked.filter((d: unknown): d is string => typeof d === 'string' && d.length > 0);
        if (linked.length > 0) state.carry = { linked, startedAt: ca.startedAt };
      }
      return state;
    }
  } catch {
    // missing or corrupt
  }
  return { running: false, updatedAt: '' };
}

/** A session's entry in the folder it runs in. 'unreadable': state.json is there but says nothing (being replaced, or damaged). */
export async function readTurn(storageDir: string, sessionId: string): Promise<TurnEntry | 'unreadable' | undefined> {
  const st = await readState(storageDir);
  if (!st.updatedAt && (await fsp.access(statePath(storageDir)).then(() => true, () => false))) return 'unreadable';
  return st.turns?.[sessionId];
}
