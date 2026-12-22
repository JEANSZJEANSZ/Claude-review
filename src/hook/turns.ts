// Turns per Claude session in one folder: pure functions on a ReviewState, no file access. Callers hold the folder's
// snapshot lock and write the result (state.ts). `running` is the summary that the extension, the storage admin and
// older versions read; every function here returns it recomputed.
import type { CallWindow, ReviewState, TurnEntry } from '../shared/types';

/** An open turn without any hook activity for this long counts as crashed. */
export const TURN_DEAD_MS = 30 * 60_000;
/** `seenAt` is written at most this often. */
const SEEN_EVERY_MS = 60_000;
const DAY_MS = 86_400_000;

/**
 * `historyAt`: the start that history files a turn under, set only when the clock went back and `startedAt` would sort
 * before a turn that began earlier. The review keeps using `startedAt`: its copies are stamped with the clock as it is.
 */
export type HistoryTurnEntry = TurnEntry & { historyAt?: number };

export const historyStart = (t: HistoryTurnEntry): number => t.historyAt ?? t.startedAt;

/**
 * `running`: any open turn, or a running folder that another session locked. A folder that is no longer running drops
 * what belongs to a running one: that lock, the windows and snapshots, and the folder-wide `unfinishedSince`.
 */
function settle(st: ReviewState): ReviewState {
  if (Object.values(st.turns ?? {}).some((t) => t.open) || (st.running && st.lockedBy)) return { ...st, running: true };
  return {
    ...st,
    running: false,
    lockedBy: undefined,
    unfinishedSince: undefined,
    calls: undefined,
    snapshot: undefined,
    nestedSnapshots: undefined,
    nestedRepos: undefined,
    nestedScan: undefined,
  };
}

/** TURN_DEAD_MS ago or longer. A time in the future (the clock was set back) counts too, except a small clock correction. */
const longAgo = (at: number, now: number): boolean => now - at >= TURN_DEAD_MS || at - now > SEEN_EVERY_MS;
const unseenTooLong = (t: TurnEntry, now: number): boolean => longAgo(t.seenAt, now);

/** Closed without a hook of that session: it counts as interrupted, but Claude may still work in it. */
const givenUp = (t: TurnEntry): TurnEntry => ({ ...t, open: false, unreported: true, unfinishedSince: t.unfinishedSince ?? t.startedAt });

/** Start of the oldest turn whose changes this session still needs to be able to undo; undefined after a normal end. */
export const unfinishedFrom = (t: TurnEntry): number | undefined => t.unfinishedSince ?? (t.open ? t.startedAt : undefined);

/** Start of the session's latest turn here; 0 when none is recorded. It also identifies that turn. */
export function turnStart(st: ReviewState, sessionId: string): number {
  return st.turns?.[sessionId]?.startedAt ?? 0;
}

/**
 * The next prompt leaves copies captured at or after this time pending (0: all of them); undefined: it keeps all. With
 * an entry for the session: its own unfinished turns. Without one, or without a session: the 0.6.0 rule, by folder.
 */
export function pendingSince(st: ReviewState, sessionId?: string): number | undefined {
  const t = sessionId ? st.turns?.[sessionId] : undefined;
  if (t) return unfinishedFrom(t);
  return st.running ? st.unfinishedSince ?? st.turnStartedAt ?? 0 : undefined;
}

/**
 * UserPromptSubmit. A turn of this session that is still open never reached its end: it counts as unfinished. Finished
 * entries are dropped after a day; unfinished ones after 90 days, when Claude Code has long deleted the session.
 */
export function openTurn(st: ReviewState, sessionId: string, now: number, prompt?: string): ReviewState {
  const own = pendingSince(st, sessionId);
  const marks = [pendingSince(st), own].filter((t): t is number => t !== undefined);
  const others = Object.entries(st.turns ?? {}).filter(([, t]) => t.open || now - t.seenAt < (t.unfinishedSince === undefined ? DAY_MS : 90 * DAY_MS));
  // A start more than a day ahead is from a clock that was plainly wrong: following it would keep every later turn there.
  const newest = Math.max(0, st.turnStartedAt ?? 0, ...Object.values(st.turns ?? {}).map(historyStart));
  const later = newest >= now && newest - now <= DAY_MS ? { historyAt: newest + 1 } : {};
  const entry: HistoryTurnEntry = { startedAt: now, seenAt: now, open: true, ...later, ...(own !== undefined ? { unfinishedSince: own } : {}), ...(prompt ? { prompt } : {}) };
  return settle({
    ...st,
    turnStartedAt: now,
    unfinishedSince: marks.length > 0 ? Math.min(...marks) : undefined,
    turns: { ...Object.fromEntries(others), [sessionId]: entry },
  });
}

/**
 * End the turn that began at `startedAt` (0: no turn was recorded, it began under an older version). Changes nothing when
 * the session's entry is another turn by now. 'finished' frees its changes for the next prompt; 'interrupted' keeps
 * them, and those of earlier unfinished turns, pending.
 */
export function endTurn(st: ReviewState, sessionId: string, startedAt: number, how: 'finished' | 'interrupted', now: number = Date.now()): ReviewState {
  if (turnStart(st, sessionId) !== startedAt) return st;
  const cur = st.turns?.[sessionId];
  if (!cur && how === 'finished') return settle(st);
  const { unfinishedSince: _, unreported: __, ...rest } = cur ?? { startedAt: 0 };
  const since = cur ? cur.unfinishedSince ?? cur.startedAt : pendingSince(st) ?? 0;
  const entry: TurnEntry = { ...rest, seenAt: now, open: false, ...(how === 'interrupted' ? { unfinishedSince: since } : {}) };
  return settle({ ...st, turns: { ...st.turns, [sessionId]: entry } });
}

/**
 * A tool call: the session is alive. Returns false when there is nothing to write: no entry, seen under a minute ago, or
 * the turn finished normally. A turn that was only taken for dead (dropDeadTurns, Unlock: `seenAt` is old) is open
 * again, because Claude was busy with one very long call. A turn that a hook ended has a fresh `seenAt`, so a late
 * PostToolUse or a background agent does not reopen it.
 */
export function touchTurn(st: ReviewState, sessionId: string, now: number): ReviewState | false {
  const t = st.turns?.[sessionId];
  if (!t || (!t.open && t.unfinishedSince === undefined)) return false;
  const unseen = now - t.seenAt;
  if (unseen >= 0 && unseen < SEEN_EVERY_MS) return false;
  const { unreported, ...rest } = t;
  const open = t.open || unseenTooLong(t, now);
  const entry: TurnEntry = { ...rest, open, seenAt: now, ...(unreported && !open ? { unreported } : {}) };
  return { ...st, running: st.running || open, turns: { ...st.turns, [sessionId]: entry } };
}

/** Open turns (except session `except`) unseen for TURN_DEAD_MS become interrupted, so a crashed session never holds the lock. */
export function dropDeadTurns(st: ReviewState, now: number, except?: string): ReviewState {
  const dead = Object.entries(st.turns ?? {}).filter(([id, t]) => id !== except && t.open && unseenTooLong(t, now));
  if (dead.length === 0) return st;
  return settle({ ...st, turns: { ...st.turns, ...Object.fromEntries(dead.map(([id, t]) => [id, givenUp(t)])) } });
}

/** Unlock, or a Stop where nobody reports interrupted turns: every open turn becomes interrupted. `linked` stays, so the next prompt treats those folders as after Esc. */
export function endAllTurns(st: ReviewState): ReviewState {
  const turns = st.turns && Object.fromEntries(Object.entries(st.turns).map(([id, t]) => [id, t.open ? givenUp(t) : t]));
  return settle({ ...st, running: false, turns });
}

/** Give up the lock of another folder's session (`lockedBy`) or of a turn without an entry; the folder's own open turns stay. */
export function releaseLock(st: ReviewState): ReviewState {
  return settle({ ...st, running: false, lockedBy: undefined, calls: undefined });
}

// ---- call windows by session (`CallWindow.sessionId`) ----

type Calls = ReviewState['calls'];
type Turns = ReviewState['turns'];

export function filterCalls(calls: Calls, keep: (w: CallWindow, key: string) => boolean): Record<string, CallWindow> {
  return Object.fromEntries(Object.entries(calls ?? {}).filter(([key, w]) => keep(w, key)));
}

/** The call may still run: its window is recent, or its session (when `turns` knows it) was seen lately. */
function mayRun(w: CallWindow, turns: Turns, now: number): boolean {
  const t = w.sessionId ? turns?.[w.sessionId] : undefined;
  return !longAgo(w.startedAt, now) || (t !== undefined && !unseenTooLong(t, now));
}

/**
 * The windows that a prompt or the end of a turn of `sessionId` leaves alone: those of other sessions. One whose session
 * shows no sign of life for TURN_DEAD_MS is dropped: an interrupted call that nobody reported (older Claude Code) or a
 * crash. A window without an id (0.6.0) belongs to whoever comes first.
 */
export function othersCalls(calls: Calls, turns: Turns, sessionId: string | undefined, now: number): Record<string, CallWindow> {
  return filterCalls(calls, (w) => !!w.sessionId && w.sessionId !== sessionId && mayRun(w, turns, now));
}

/** The oldest shell call of another session whose turn is open (or unknown here): what changed since then can be its work. */
export function rivalCall(calls: Calls, turns: Turns, sessionId: string | undefined, now: number): CallWindow | undefined {
  return Object.values(othersCalls(calls, turns, sessionId, now))
    .filter((w) => turns?.[w.sessionId!]?.open !== false)
    .sort((a, b) => a.startedAt - b.startedAt)[0];
}

/** The session folder's state after a turn: without the windows of a turn that is over. While another turn is open, a window opened late stays. */
export function callsAfter(before: Calls, after: ReviewState, sessionId: string | undefined, now: number): Record<string, CallWindow> {
  return after.running ? filterCalls(before, (w) => mayRun(w, after.turns, now)) : othersCalls(before, after.turns, sessionId, now);
}

// ---- linked folders by session (`TurnEntry.linked`). The folder-wide `linked` is their sum, for 0.6.0 ----

/** Every linked folder that a session's entry names. */
export function claimedLinks(turns: Turns): string[] {
  return [...new Set(Object.values(turns ?? {}).flatMap((t) => t.linked ?? []))];
}

/** The folders this session linked, and those no entry names: from 0.6.0, or linked without a session id. */
export function linksOf(st: ReviewState, sessionId: string | undefined): string[] {
  const claimed = new Set(claimedLinks(st.turns));
  return [...new Set([...((sessionId && st.turns?.[sessionId]?.linked) || []), ...(st.linked ?? []).filter((d) => !claimed.has(d))])];
}

/** Record a linked folder for this session; false when it is recorded already. */
export function addLink(st: ReviewState, dir: string, sessionId: string | undefined): ReviewState | false {
  const t = sessionId ? st.turns?.[sessionId] : undefined;
  const all = st.linked ?? [];
  if (all.includes(dir) && (!t || t.linked?.includes(dir))) return false;
  const turns = t && !t.linked?.includes(dir) ? { ...st.turns, [sessionId!]: { ...t, linked: [...(t.linked ?? []), dir] } } : st.turns;
  return { ...st, linked: all.includes(dir) ? all : [...all, dir], turns };
}

/** This session's links (see linksOf) are dealt with; those of other sessions stay. */
export function dropLinks(st: ReviewState, sessionId: string | undefined): ReviewState {
  const t = sessionId ? st.turns?.[sessionId] : undefined;
  const turns = t?.linked ? { ...st.turns, [sessionId!]: { ...t, linked: undefined } } : st.turns;
  return { ...st, turns, linked: claimedLinks(turns) };
}

/** An open turn of another session works in the linked folder `dir`: it stays locked. */
export function linkedByOther(st: ReviewState, dir: string, sessionId: string | undefined): boolean {
  return Object.entries(st.turns ?? {}).some(([id, t]) => id !== sessionId && t.open && t.linked?.includes(dir));
}
