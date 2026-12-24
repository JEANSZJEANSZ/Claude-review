// Hook input contract verified against https://code.claude.com/docs/en/hooks
// (docs.claude.com redirects there): stdin JSON carries tool_name, tool_input, cwd;
// env CLAUDE_PROJECT_DIR is exported to command hooks; settings shape is
// hooks.<Event>[].matcher + .hooks[].{type:"command",command}. matcher is ignored
// for UserPromptSubmit/Stop. tool_input.notebook_path (NotebookEdit) could not be
// confirmed from the fetched part of the page; handled defensively.
import * as nodeFs from 'node:fs';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { baselinePath, liveRoot, protectStorage, readRootMarker, sameDir, storageDirFor, storageRoot } from '../shared/paths';
import { birthtimeReliable } from './birthtime';
import { captureBaseline, isProbeFile, routeFor } from './capture';
import { copyBeforeEdit, endTurnHistory, foldersWithTurn, historyLimits, historySink, markIncomplete, projectOf, trimHistory, turnOf, type HistorySink, type Turn } from './historyWriter';
import type { BaselineRecord, CallWindow, ReviewState } from '../shared/types';
import { hasEvent, parseSettings } from '../install/settings';
import { readText, settingsFilePath } from '../install/settingsFile';
import { noteChange, readChanges, type Change } from '../shared/changes';
import { keepPendingBaselines } from '../shared/keep';
import { plural } from '../shared/plural';
import { cutPrompt, turnIdOf } from '../shared/history';
import { appendNotice, isRecentDuplicate } from './notices';
import type { ShadowOptions } from './shadow';
import { SNAPSHOT_BUDGET_MS, diffSinceSnapshot, fillBaselinesFromSnapshot, maybeGc, noteAddSkips, scanNestedRepos, snapshotAll, withSnapshotLock } from './shadow';
import { readState, readTurn, updateState, writeState } from './state';
import {
  addLink, callsAfter, claimedLinks, dropDeadTurns, dropLinks, endAllTurns, endTurn, filterCalls, linkedByOther, linksOf, openTurn, othersCalls, pendingSince, releaseLock, rivalCall,
  historyStart, touchTurn, turnStart, unfinishedFrom,
} from './turns';
import { clearUserSaves, editorSaveSkip, readUserSaves } from './userSaves';

const TRACKED_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
/** MCP tools that probably change files; they get a snapshot window like a shell call. */
const MCP_FILE_RE = /write|edit|create|move|rename|delete|file|patch/i;
/** One hook run's overall budget: Claude waits on every hook run, and a run killed mid-way leaves locks and windows behind. */
const RUN_BUDGET_MS = 45000;
/** Interrupt hooks are killed after 30 s (Claude Code's default for that event). */
const INTERRUPT_BUDGET_MS = 25000;
/** SessionEnd entries ask for 10 s (install/settings.ts). */
const SESSION_END_BUDGET_MS = 8000;
/** Below this much time left, optional folders/windows are skipped (and logged). */
const MIN_SLICE_MS = 2000;
/** Stop keeps this much back for the unlock writes. */
const UNLOCK_RESERVE_MS = 3000;
/** Pre/Post wait for a LIVE lock holder up to this long (a holder may be mid-snapshot), never past the run's budget. */
const CALL_LOCK_WAIT_MS = 15000;
/** UserPromptSubmit / routed-edit lock wait. */
const LOCK_WAIT_MS = 5000;
/** After a reset without the lock: how long to wait for the lock to check that the reset survived. */
const RECHECK_WAIT_MS = 1000;
/** A sign of life waits this long for the lock; when it is busy, the next tool call writes it. */
const TOUCH_WAIT_MS = 1000;
/** Notes about changed files that are written at the same time. */
const NOTE_GROUP = 16;
/** The longest the end of a turn spends on the history of one folder. */
const HISTORY_END_MS = 5000;
/** And the least it gets when closing the folder's windows used up its share. */
const HISTORY_END_MIN_MS = 1000;
/** UserPromptSubmit auto-keep: the longest it may spend deleting old baselines (all folders together). */
const AUTO_KEEP_BUDGET_MS = 10000;

function isWindowed(tool: string | undefined): boolean {
  return tool === 'Bash' || tool === 'PowerShell' || (!!tool && tool.startsWith('mcp__') && MCP_FILE_RE.test(tool));
}

function callWait(deadline: number): number {
  return Math.max(0, Math.min(CALL_LOCK_WAIT_MS, deadline - Date.now()));
}

/** Time share for one of `n` remaining jobs out of what is left until `deadline`. */
function share(deadline: number, n: number): number {
  return Date.now() + Math.max(0, deadline - Date.now()) / Math.max(1, n);
}

async function log(storageDir: string | undefined, event: string, message: string): Promise<void> {
  if (!storageDir) return;
  try {
    await fsp.mkdir(storageDir, { recursive: true });
    await fsp.appendFile(path.join(storageDir, 'hook.log'), `${new Date().toISOString()} ${event} ${message}\n`);
  } catch {
    // logging must never fail the hook
  }
}

const LAST_USED_EVERY_MS = 3_600_000;

/**
 * Writes `<storageDir>/last-used.json` = `{ "at": <epoch ms> }`, at most once an hour (the storage admin reads it for
 * prune). Written through a temp file and rename. Never throws: a failed write is logged to hook.log.
 */
export async function touchLastUsed(storageDir: string, now: number = Date.now()): Promise<void> {
  const file = path.join(storageDir, 'last-used.json');
  try {
    const at: unknown = JSON.parse(await fsp.readFile(file, 'utf8'))?.at;
    if (typeof at === 'number' && now - at >= 0 && now - at < LAST_USED_EVERY_MS) return;
  } catch {
    // missing or corrupt: write it
  }
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    await fsp.mkdir(storageDir, { recursive: true });
    await fsp.writeFile(tmp, JSON.stringify({ at: now }));
    await fsp.rename(tmp, file);
  } catch (e) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    await log(storageDir, 'last-used', `write failed: ${(e as Error)?.message ?? String(e)}`);
  }
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

/** `claudeReview.trackBash`, mirrored by the extension into config.json; missing/unreadable means on. */
async function trackBash(storageDir: string): Promise<boolean> {
  try {
    const cfg = JSON.parse(await fsp.readFile(path.join(storageDir, 'config.json'), 'utf8'));
    return cfg?.trackBash !== false;
  } catch {
    return true;
  }
}

/** `claudeReview.snapshotBudgetSeconds` (5..50, mirrored into config.json) in ms; missing or invalid means the 20 s default. A cap only: the run's own deadline still wins. */
export async function snapshotBudgetMs(storageDir: string): Promise<number> {
  try {
    const cfg = JSON.parse(await fsp.readFile(path.join(storageDir, 'config.json'), 'utf8'));
    const s = cfg?.snapshotBudgetSeconds;
    if (typeof s === 'number' && Number.isFinite(s) && s >= 5 && s <= 50) return Math.round(s * 1000);
  } catch {
    // missing or unreadable
  }
  return SNAPSHOT_BUDGET_MS;
}

/** Record `linkedDir` in the session folder's state. Caller holds the session folder's snapshot lock. */
async function addLinked(sessionDir: string, linkedDir: string, sessionId: string | undefined): Promise<void> {
  await updateState(sessionDir, (st) => addLink(st, linkedDir, sessionId));
}

/** Start of this session's turn as recorded in its session folder; without an entry the folder's latest prompt. */
function startOf(st: ReviewState, sessionId: string | undefined): number | undefined {
  return (sessionId && turnStart(st, sessionId)) || st.turnStartedAt;
}

/** Other open folders (from root.json) that are tracked and not busy with a session of their own. Unlocked peek; rechecked under each folder's lock. */
async function siblingTargets(projectDir: string, sessionDir: string, env: NodeJS.ProcessEnv): Promise<{ proj: string; dir: string }[]> {
  const out: { proj: string; dir: string }[] = [];
  for (const sib of (liveRoot(sessionDir)?.siblings ?? [])) {
    if (sameDir(sib, projectDir)) continue;
    const dir = storageDirFor(sib, env);
    try {
      if (!liveRoot(dir) || !(await trackBash(dir))) continue;
      const st = await readState(dir);
      if (st.running && st.lockedBy !== sessionDir) continue;
      out.push({ proj: sib, dir });
    } catch {
      // unreadable sibling: skip
    }
  }
  return out;
}

/** The window with the smallest startedAt; every change since it happened inside some open call. */
function oldestOf(calls: CallWindow[]): CallWindow | undefined {
  let best: CallWindow | undefined;
  for (const w of calls) if (!best || w.startedAt < best.startedAt) best = w;
  return best;
}

interface Ctx {
  env: NodeJS.ProcessEnv;
  shadowLog: (m: string) => void;
  /** Absolute epoch-ms end of this hook run's budget. */
  deadline: number;
  /** The hook input's `session_id`, stamped on every baseline this run writes. */
  sessionId?: string;
  /** The session folder's storage dir, where the session's turn is recorded. */
  sd: string;
  /** Turns looked up in this run, by session: a later prompt must not take over what this run records. */
  turns: Map<string, Turn>;
  /** Folders where a change may have been missed, with their project folder; written to the history at the end of the run. */
  missed: Map<string, string>;
  /** Creation-time probe answers of this run, by folder: probed at most once each. */
  birth?: Map<string, boolean>;
}

/** Whether the creation time can be trusted in `projectDir` (probed once per folder and run; the probe itself caches per device). */
async function birthOf(ctx: Ctx, projectDir: string): Promise<boolean> {
  const memo = (ctx.birth ??= new Map<string, boolean>());
  let v = memo.get(projectDir);
  if (v === undefined) {
    v = await birthtimeReliable(projectDir, { root: storageRoot(ctx.env) });
    memo.set(projectDir, v);
  }
  return v;
}

/** Shadow options for one folder: log, the folder's budget cap, its deadline slice, and notices the extension shows. */
async function snapshotOpts(projectDir: string, dir: string, ctx: Ctx, deadline: number): Promise<ShadowOptions> {
  return {
    log: ctx.shadowLog,
    sessionId: ctx.sessionId,
    birthtimeReliable: await birthOf(ctx, projectDir),
    deadline,
    snapshotBudgetMs: await snapshotBudgetMs(dir),
    notice: noticeWriter(projectDir, dir, ctx),
  };
}

/** A session's turn: from the session folder, or from `dir` for a session that runs there. */
async function turnFor(ctx: Ctx, sessionId: string | undefined, dir: string): Promise<Turn | undefined> {
  if (!sessionId) return undefined;
  const known = ctx.turns.get(sessionId);
  if (known) return known;
  const turn = turnOf(sessionId, (await readState(ctx.sd)).turns?.[sessionId] ?? (await readState(dir)).turns?.[sessionId]);
  if (turn) ctx.turns.set(sessionId, turn);
  return turn;
}

/** The turn to record history for in `dir`; undefined: no turn, or history is off there. */
async function historyTurn(ctx: Ctx, dir: string, sessionId: string | undefined): Promise<Turn | undefined> {
  try {
    return (await historyLimits(dir)).maxTurns > 0 ? await turnFor(ctx, sessionId, dir) : undefined;
  } catch (e) {
    ctx.shadowLog(`history: ${(e as Error)?.message ?? String(e)}`);
    return undefined;
  }
}

async function historyFor(ctx: Ctx, dir: string, projectDir: string, sessionId: string | undefined): Promise<HistorySink | undefined> {
  const turn = await historyTurn(ctx, dir, sessionId);
  return turn && historySink(dir, projectDir, turn, ctx.shadowLog);
}

/** A change in `dir` may not be saved: mark the session's turn there. */
function missed(ctx: Ctx, dir: string, projectDir: string): void {
  ctx.missed.set(dir, projectDir);
}

/** Before a folder is released: calls of this session that are still open there are dropped, so their changes are not saved. */
async function markDropped(ctx: Ctx, dir: string, turn: Turn | undefined): Promise<void> {
  try {
    if (!turn || !Object.values((await readState(dir)).calls ?? {}).some((w) => w.sessionId === turn.sessionId)) return;
    const projectDir = await projectOf(dir);
    if (projectDir && (await historyLimits(dir)).maxTurns > 0) await markIncomplete(dir, projectDir, turn, ctx.shadowLog);
  } catch (e) {
    ctx.shadowLog(`history: ${(e as Error)?.message ?? String(e)}`);
  }
}

/** Write the noted marks, only that of `only` when given. */
async function writeMissed(ctx: Ctx, only?: string): Promise<void> {
  for (const [dir, projectDir] of ctx.missed) {
    if (only !== undefined && dir !== only) continue;
    const turn = await historyTurn(ctx, dir, ctx.sessionId);
    if (turn) await markIncomplete(dir, projectDir, turn, ctx.shadowLog);
    ctx.missed.delete(dir);
  }
}

/** The `notice` callback for one folder: appends to its notices.json; a failed write is only logged. */
function noticeWriter(projectDir: string, dir: string, ctx: Ctx): NonNullable<ShadowOptions['notice']> {
  const { shadowLog } = ctx;
  return (kind, message) => {
    missed(ctx, dir, projectDir); // every notice is about changes that may be missing
    try {
      appendNotice(dir, { kind, folder: projectDir, message });
    } catch (e) {
      shadowLog(`cannot write notice: ${(e as Error)?.message ?? String(e)}`);
    }
  };
}

/**
 * Pre: open a window in the session folder, then in each live sibling. Locks are taken one at a time, never nested:
 * the session's lock covers its own snapshot, window write and sibling links; each sibling's own lock covers that
 * sibling's snapshot and state write.
 */
async function openWindows(projectDir: string, sd: string, key: string, background: boolean, ctx: Ctx): Promise<void> {
  const { env, shadowLog } = ctx;
  const sibs = await siblingTargets(projectDir, sd, env);
  const t0 = Date.now();
  const linkedOk = await withSnapshotLock(sd, async () => {
    if (!(await readState(sd)).running) return false;
    const snap = await snapshotAll(projectDir, sd, await snapshotOpts(projectDir, sd, ctx, share(ctx.deadline, 1 + sibs.length)));
    if (!snap) {
      missed(ctx, sd, projectDir); // not every reason gives a notice (the hour after git was not found)
      return false;
    }
    // startedAt right after the snapshot, inside the lock: window order then equals snapshot order.
    const win: CallWindow = { ...(snap.tree ? { tree: snap.tree } : {}), nested: snap.nested, repos: snap.repos, scan: snap.scan, startedAt: Date.now(), background, sessionId: ctx.sessionId };
    let wrote = false;
    await updateState(sd, (st) => {
      if (!st.running) return false; // a late Pre (Stop already ran) writes nothing
      st.calls = { ...(st.calls ?? {}), [key]: win };
      wrote = true;
    });
    if (!wrote) return false;
    for (const s of sibs) await addLinked(sd, s.dir, ctx.sessionId); // before locking them, so Stop always finds them
    shadowLog(`window ${key} opened in ${Date.now() - t0} ms; ${Object.keys((await readState(sd)).calls ?? {}).length} open`);
    return true;
  }, callWait(ctx.deadline));
  if (linkedOk === undefined) {
    shadowLog('snapshot lock busy; call not windowed');
    missed(ctx, sd, projectDir);
    // No window means Post and Stop have nothing to diff against: tell the user instead of missing the changes silently.
    const msg = 'the folder was busy (for example Compact Storage); shell changes of a call may not be recorded';
    if (!isRecentDuplicate(sd, 'fill-incomplete', msg)) noticeWriter(projectDir, sd, ctx)('fill-incomplete', msg); // one per minute, not one per call
  }
  if (!linkedOk) return;
  for (let i = 0; i < sibs.length; i++) {
    const s = sibs[i];
    if (ctx.deadline - Date.now() < MIN_SLICE_MS) {
      shadowLog(`out of time: sibling ${s.proj} not windowed`);
      break;
    }
    try {
      const r = await withSnapshotLock(s.dir, async () => {
        const st = await readState(s.dir);
        if (st.running && st.lockedBy !== sd) return false; // busy with its own (or another) session
        if (!(await readState(sd)).running) return false; // the session already stopped: lock nothing
        const snap = await snapshotAll(s.proj, s.dir, await snapshotOpts(s.proj, s.dir, ctx, share(ctx.deadline, sibs.length - i)));
        if (!snap) return false;
        const turnStartedAt = startOf(await readState(sd), ctx.sessionId);
        const win: CallWindow = { ...(snap.tree ? { tree: snap.tree } : {}), nested: snap.nested, repos: snap.repos, scan: snap.scan, startedAt: Date.now(), background, sessionId: ctx.sessionId };
        await updateState(s.dir, (cur) => {
          cur.running = true;
          cur.lockedBy = sd;
          if (turnStartedAt) cur.turnStartedAt = turnStartedAt;
          cur.calls = { ...(cur.calls ?? {}), [key]: win };
        });
        return true;
      }, callWait(ctx.deadline));
      if (r === undefined) shadowLog(`sibling ${s.proj}: lock busy; not windowed`);
    } catch (e) {
      shadowLog(`sibling window error (${s.proj}): ${(e as Error)?.message ?? String(e)}`);
    }
  }
}

/**
 * The windows of one folder that this session closes: its own, and those without an id (0.6.0) unless the folder is
 * locked by another session (`foreign`).
 */
function ownCalls(st: ReviewState, sessionId: string | undefined, foreign: boolean): Record<string, CallWindow> {
  return filterCalls(st.calls, (w) => (w.sessionId ? w.sessionId === sessionId : !foreign));
}

/** This session's turn, for a note about a file it changed (shared/changes.ts). Undefined when no copy has to wait for it: no entry, or a normal end. */
async function changer(sd: string, sessionId: string | undefined): Promise<Pick<Change, 'id' | 'turn' | 'home'> | undefined> {
  const t = sessionId ? (await readState(sd)).turns?.[sessionId] : undefined;
  return t && unfinishedFrom(t) !== undefined ? { id: sessionId!, turn: t.startedAt, home: sd } : undefined;
}

/** Under `dir`'s lock: a shell call of this session changed files that have a copy already (`passed`). False when some could not be noted. */
async function notePassed(dir: string, sd: string, passed: string[] | undefined, ctx: Ctx): Promise<boolean> {
  const who = passed && (await changer(sd, ctx.sessionId));
  if (!passed || !who) return true;
  let failed = 0;
  for (let i = 0; i < passed.length; i += NOTE_GROUP) {
    if (Date.now() > ctx.deadline) {
      failed += passed.length - i;
      break;
    }
    const done = await Promise.allSettled(passed.slice(i, i + NOTE_GROUP).map((rel) => noteChange(baselinePath(dir, rel), who)));
    failed += done.filter((r) => r.status === 'rejected').length;
  }
  if (failed > 0) ctx.shadowLog(`${plural(failed, 'file')} changed by this session could not be noted in ${dir}`);
  return failed === 0;
}

/**
 * PreToolUse of an edit: save the copy. When the file has one already, or belongs to another folder (whose state does not
 * know this session), note the session next to it. A copy that auto-keep deletes in between is made again.
 */
async function captureEdit(projectDir: string, file: string, sd: string, dir: string | undefined, relPath: string, ctx: Ctx): Promise<void> {
  for (let i = 0; i < 3; i++) {
    const res = await captureBaseline(projectDir, file, ctx.env, ctx.sessionId);
    if (!dir || res === 'outside' || (res === 'created' && dir === sd)) return;
    const who = await changer(sd, ctx.sessionId);
    if (!who) return;
    const copy = baselinePath(dir, relPath);
    let noted = await noteChange(copy, who, true);
    if (noted === 'other') noted = (await withSnapshotLock(dir, () => noteChange(copy, who), LOCK_WAIT_MS)) ?? (await noteChange(copy, who));
    if (noted !== 'gone') return;
  }
}

/**
 * Close window `key` of one folder under that folder's lock: diff against the OLDEST open window there (changes since
 * then all happened inside some open call), then delete only this call's own window. A background window stays open.
 * The oldest window can be another session's: what changed since then gets that session's id, because its call began
 * first and may have made the change. So a change inside the calls of both has one copy, from before both calls.
 * Two passes when this call's own window is newer than the oldest: the first skips editor saves since the oldest
 * window's start, the second diffs against this call's own pre-call tree and skips only saves since its own start. A
 * file you saved after the oldest window opened and this call then changed gets your saved content as its baseline.
 */
async function closeWindowIn(dir: string, projectDir: string, key: string, ctx: Ctx, expectLockedBy?: string): Promise<void> {
  const { shadowLog } = ctx;
  try {
    const r = await withSnapshotLock(dir, async () => {
      const st = await readState(dir);
      const foreign = expectLockedBy !== undefined && st.lockedBy !== expectLockedBy;
      const mine = ownCalls(st, ctx.sessionId, foreign);
      const win = mine[key];
      if (foreign && !win) return true; // the folder's own session took over; a call that was open then still closes here
      if (win?.background) return true; // closed at Stop
      const turns = expectLockedBy === undefined ? st.turns : { ...st.turns, ...(await readState(expectLockedBy)).turns };
      const rival = rivalCall(st.calls, turns, ctx.sessionId, Date.now());
      // A call without a window of its own (its Pre was not windowed) still diffs against the oldest open window.
      const base = oldestOf([...Object.values(mine), ...(rival ? [rival] : [])]);
      if (!base) {
        shadowLog(`no open window for ${key} in ${dir}${st.running ? '' : ' (not running)'}`);
        return true;
      }
      if (!win) shadowLog(`no window for ${key} in ${dir}; diffing against the oldest open one`);
      if (ctx.deadline - Date.now() < MIN_SLICE_MS) {
        shadowLog(`out of time: window ${key} left open for Stop`);
        return true;
      }
      let complete = false;
      try {
        const saves = readUserSaves(dir);
        const own = win && win !== base && win.startedAt > base.startedAt ? win : undefined;
        const skip = editorSaveSkip(saves, base.startedAt, shadowLog);
        const addSkips = new Set<string>(); // shared by both passes: one notice for the run
        const baseSession = base.sessionId ?? ctx.sessionId;
        const first = await diffSinceSnapshot(projectDir, dir, base, { ...(await snapshotOpts(projectDir, dir, ctx, own ? share(ctx.deadline, 2) : ctx.deadline)), sessionId: baseSession, skip, addSkips, history: await historyFor(ctx, dir, projectDir, baseSession) });
        complete = first.complete;
        // Since another session's window: that session notes them itself when it closes.
        if ((base.sessionId ?? ctx.sessionId) === ctx.sessionId) complete = (await notePassed(dir, expectLockedBy ?? dir, first.passed, ctx)) && complete;
        if (own) {
          // Existing baselines win, so this only adds paths the first pass skipped as saved since the oldest window.
          const ownSkip = editorSaveSkip(saves, own.startedAt, shadowLog);
          const r = await diffSinceSnapshot(projectDir, dir, own, { ...(await snapshotOpts(projectDir, dir, ctx, ctx.deadline)), skip: ownSkip, addSkips, history: await historyFor(ctx, dir, projectDir, ctx.sessionId) });
          complete = complete && r.complete;
          complete = (await notePassed(dir, expectLockedBy ?? dir, r.passed, ctx)) && complete;
        }
        noteAddSkips({ addSkips, birthtimeReliable: await birthOf(ctx, projectDir), notice: noticeWriter(projectDir, dir, ctx) });
      } catch (e) {
        shadowLog(`window ${key} diff failed; left open for Stop: ${(e as Error)?.message ?? String(e)}`);
        return true;
      }
      if (!complete) {
        shadowLog(`window ${key} diff incomplete; left open for Stop`);
        return true;
      }
      if (win) {
        await updateState(dir, (cur) => {
          if (!cur.calls?.[key]) return false;
          const rest = { ...cur.calls };
          delete rest[key];
          cur.calls = rest;
        });
      }
      return true;
    }, callWait(ctx.deadline));
    if (r === undefined) shadowLog(`snapshot lock busy; window ${key} left for Stop`);
  } catch (e) {
    shadowLog(`window close error (${dir}): ${(e as Error)?.message ?? String(e)}`);
  }
}

/** The turn that a Stop, Interrupt or StopFailure hook ends, as that hook read it at its start. */
interface Ending {
  /** The session folder's storage dir. */
  sd: string;
  projectDir: string;
  sessionId?: string;
  /** Start of the session's turn; 0 when none was recorded. */
  startedAt: number;
  /** Its history entry. */
  turnId?: string;
  how: 'finished' | 'interrupted';
}

/** False once the session has sent a new prompt: that turn owns the locks and windows now. Always true without a session id. */
function sameTurn(st: ReviewState, end: Ending): boolean {
  return !end.sessionId || turnStart(st, end.sessionId) === end.startedAt;
}

/** True when the project's settings run this hook at Esc. Without that entry, or when the file cannot be read: false. */
function interruptReported(projectDir: string): boolean {
  try {
    return hasEvent(parseSettings(readText(settingsFilePath(projectDir)) ?? ''), 'Interrupt');
  } catch {
    return false;
  }
}

/**
 * The session folder's state after the turn. A crashed turn of another session does not keep it locked. At a Stop, no
 * other turn does when interrupted turns are not reported (older Claude Code): it may have ended with Esc long ago.
 */
function closeTurn(st: ReviewState, end: Ending): ReviewState {
  const now = Date.now();
  let next = end.sessionId ? dropDeadTurns(endTurn(st, end.sessionId, end.startedAt, end.how), now, end.sessionId) : releaseLock(st);
  if (end.how === 'finished' && Object.values(next.turns ?? {}).some((t) => t.open) && !interruptReported(end.projectDir)) next = endAllTurns(next);
  return { ...next, calls: callsAfter(st.calls, next, end.sessionId, now) }; // such a turn may be alive after all: its windows stay
}

/**
 * Unlock `dir` when the session folder `sd` still holds its lock and no other open turn there links it, and drop the
 * windows this session left in it. Call under `dir`'s lock, or as the fallback that must unlock.
 */
async function releaseFrom(dir: string, sd: string, sessionId?: string): Promise<void> {
  const s = await readState(sd);
  await updateState(dir, (cur) => {
    if (cur.lockedBy === sd && !linkedByOther(s, dir, sessionId)) return { ...releaseLock(cur), calls: othersCalls(cur.calls, { ...cur.turns, ...s.turns }, sessionId, Date.now()) };
    const calls = filterCalls(cur.calls, (w) => !sessionId || w.sessionId !== sessionId);
    return Object.keys(calls).length === Object.keys(cur.calls ?? {}).length ? false : { ...cur, calls };
  });
}

/** Unlock the folders linked only by turns that are over without having unlocked them: a crash, or Esc in an older Claude Code. */
async function releaseStrays(sd: string, ctx: Ctx, until: number): Promise<void> {
  for (const dir of claimedLinks((await readState(sd)).turns)) {
    try {
      if (linkedByOther(await readState(sd), dir, undefined) || (await readState(dir)).lockedBy !== sd) continue;
      const wait = Math.max(0, Math.min(LOCK_WAIT_MS, until - Date.now()));
      if ((await withSnapshotLock(dir, async () => (await releaseFrom(dir, sd), true), wait)) === undefined) await releaseFrom(dir, sd);
    } catch (e) {
      ctx.shadowLog(`unlock failed (${dir}): ${(e as Error)?.message ?? String(e)}`);
    }
  }
}

/** Note the end of the turn in one folder's history. Call under that folder's lock. */
async function endHistory(dir: string, projectDir: string | undefined, ctx: Ctx, end: Ending, until: number): Promise<void> {
  if (!end.turnId) return;
  try {
    // After a new prompt the files no longer show what this turn left behind.
    const files = sameTurn(await readState(end.sd), end);
    // The folder's own share of the run, but never nothing, and never into the time kept back for the unlock.
    const deadline = Math.min(ctx.deadline - UNLOCK_RESERVE_MS, Date.now() + HISTORY_END_MS, Math.max(until, Date.now() + HISTORY_END_MIN_MS));
    await endTurnHistory(dir, projectDir ?? (await projectOf(dir)), end.turnId, { how: end.how, files, deadline, log: ctx.shadowLog });
  } catch (e) {
    ctx.shadowLog(`history: ${(e as Error)?.message ?? String(e)}`);
  }
}

/**
 * Work at the end of a turn for one folder: close this session's open windows oldest-first, then a 0.3.x turn snapshot
 * if present, then always unlock it, unless another turn is still open in it. A folder other than the session folder is
 * only touched while the session folder locks it or it holds windows of this session, and nothing is touched once the
 * session has begun a new turn (Claude Code does not wait for the Interrupt hook). `deadline` bounds the closing work;
 * the unlock does not depend on it.
 */
async function finishFolder(dir: string, projectDir: string | undefined, fill: boolean, ctx: Ctx, deadline: number, end: Ending): Promise<boolean> {
  const { shadowLog, sessionId } = ctx;
  const own = dir === end.sd;
  let had = false;
  /** The windows this run closed (or ran out of time for): the unlock write removes exactly these. */
  let closed: string[] = [];
  const work = async (): Promise<void> => {
    const st = await readState(dir);
    const s = own ? st : await readState(end.sd);
    if (!sameTurn(s, end)) return; // a new turn: the session folder's state decides, also for a linked folder
    const foreign = !own && st.lockedBy !== end.sd;
    const windows = Object.entries(ownCalls(st, sessionId, foreign)).sort((x, y) => x[1].startedAt - y[1].startedAt);
    closed = windows.map(([key]) => key);
    const legacy = !foreign && !!(st.snapshot || st.nestedSnapshots);
    had = windows.length > 0 || legacy;
    if (!fill || !projectDir || !had) return;
    // Another session's call that began before ours stays open, but what changed since then is recorded first, for that
    // session (see closeWindowIn): our windows' trees may already hold its changes.
    const rival = rivalCall(st.calls, { ...st.turns, ...s.turns }, sessionId, Date.now());
    if (rival && windows.length > 0 && rival.startedAt < windows[0][1].startedAt) windows.unshift([`of session ${rival.sessionId}`, rival]);
    let left = windows.length + (legacy ? 1 : 0);
    const saves = readUserSaves(dir);
    const addSkips = new Set<string>(); // shared by every window and the legacy fill: one guard notice per Stop run
    const reliable = await birthOf(ctx, projectDir);
    for (const [key, w] of windows) {
      if (deadline - Date.now() < MIN_SLICE_MS) {
        shadowLog(`out of time: window ${key} not closed`);
        missed(ctx, dir, projectDir);
      } else {
        try {
          const skip = editorSaveSkip(saves, w.startedAt, shadowLog);
          const history = await historyFor(ctx, dir, projectDir, w.sessionId ?? sessionId);
          const r = await diffSinceSnapshot(projectDir, dir, w, { log: shadowLog, sessionId: w.sessionId ?? sessionId, birthtimeReliable: reliable, deadline: share(deadline, left), skip, notice: noticeWriter(projectDir, dir, ctx), addSkips, history });
          if (!r.complete) {
            shadowLog(`stop: window ${key} closed incomplete`); // the turn is over: dropped either way
            noticeWriter(projectDir, dir, ctx)('fill-incomplete', 'some shell changes could not be recorded before the turn ended');
          }
          if (end.how === 'interrupted' && (w.sessionId ?? sessionId) === sessionId) await notePassed(dir, end.sd, r.passed, ctx); // after a normal end no copy waits for this turn
        } catch (e) {
          shadowLog(`stop window error (${key}): ${(e as Error)?.message ?? String(e)}`);
          missed(ctx, dir, projectDir);
        }
      }
      left--;
    }
    if (legacy) {
      // A 0.3.1 state has a snapshot but no repo list: rescan (time-limited) so nested repos are excluded from the top
      // level. Every repo found then counts as old (scan.at = now), so none is wrongly treated as created mid-turn.
      let repos = st.nestedRepos;
      let scan = st.nestedScan;
      if (!repos) {
        const sc = await scanNestedRepos(projectDir, dir, Math.min(deadline, Date.now() + 10000));
        repos = sc.repos;
        scan = { truncated: sc.truncated, at: Date.now() };
      }
      await fillBaselinesFromSnapshot(projectDir, dir, st.snapshot, { log: shadowLog, sessionId, birthtimeReliable: reliable, deadline, notice: noticeWriter(projectDir, dir, ctx), addSkips }, st.nestedSnapshots ?? {}, repos, scan);
    }
    noteAddSkips({ addSkips, birthtimeReliable: reliable, notice: noticeWriter(projectDir, dir, ctx) });
  };
  let unlocked = false;
  const unlock = async (): Promise<void> => {
    unlocked = true;
    try {
      const s = own ? undefined : await readState(end.sd);
      const same = !s || sameTurn(s, end);
      await updateState(dir, (cur) => {
        // Read again here: a prompt that found the lock busy has reset the state while the windows were being closed.
        if (!same || (own && !sameTurn(cur, end))) {
          shadowLog(`a new turn has begun; ${dir} is left as it is`);
          return false;
        }
        if (s) {
          const calls = filterCalls(cur.calls, (_, key) => !closed.includes(key));
          if (cur.lockedBy === end.sd && !linkedByOther(s, dir, sessionId)) return { ...releaseLock(cur), calls: othersCalls(calls, { ...cur.turns, ...s.turns }, sessionId, Date.now()) };
          return closed.length > 0 ? { ...cur, calls } : false;
        }
        const next = closeTurn(cur, end);
        const calls = filterCalls(next.calls, (_, key) => !closed.includes(key));
        return { ...next, calls, snapshot: undefined, nestedSnapshots: undefined, nestedRepos: undefined, nestedScan: undefined };
      });
    } catch (e) {
      shadowLog(`unlock failed (${dir}): ${(e as Error)?.message ?? String(e)}`);
    }
  };
  /** Both in one hold of the lock, so a waiting prompt sees either the running turn or the ended one. */
  const finish = async (): Promise<true> => {
    try {
      await work();
    } catch (e) {
      shadowLog(`stop fill error (${dir}): ${(e as Error)?.message ?? String(e)}`);
    }
    await writeMissed(ctx, dir); // before the unlock: the views read the history then
    await endHistory(dir, projectDir, ctx, end, deadline);
    await unlock();
    return true;
  };
  try {
    // A busy lock at Stop means another hook is mid-way: do not wait it out, and never skip the unlock. After an
    // interruption the holder can be the next prompt: wait for it, so the write below cannot cross its write.
    const wait = end.how === 'interrupted' ? Math.max(own ? LOCK_WAIT_MS : 0, callWait(deadline)) : LOCK_WAIT_MS;
    if ((await withSnapshotLock(dir, finish, wait)) === undefined) {
      shadowLog(`snapshot lock busy at Stop (${dir}); closing without it`);
      await finish();
    }
  } catch (e) {
    shadowLog(`stop fill error (${dir}): ${(e as Error)?.message ?? String(e)}`);
  } finally {
    if (!unlocked) await unlock(); // must always unlock, before any optional work
  }
  return had;
}

/**
 * SessionEnd: the session ended in the middle of its turn (window closed, /clear, another session resumed). Ends that turn
 * as interrupted and unlocks. A turn that was given up before (`unreported`) is over for certain now. State writes only,
 * no diff: Claude Code gives these hooks little time.
 */
async function endSession(sd: string, projectDir: string, ctx: Ctx): Promise<void> {
  const { sessionId, shadowLog } = ctx;
  const goesOn = (st: ReviewState) => st.turns?.[sessionId!]?.open || st.turns?.[sessionId!]?.unreported;
  const st = await readState(sd);
  if (!sessionId || !goesOn(st)) return; // nothing to end: create and write nothing
  const turn = turnOf(sessionId, st.turns?.[sessionId]);
  // Calls that are still open are never recorded now.
  if (Object.values(st.calls ?? {}).some((w) => w.sessionId === sessionId)) missed(ctx, sd, projectDir);
  await writeMissed(ctx);
  if (turn) {
    for (const dir of await foldersWithTurn(storageRoot(ctx.env), turn.turnId)) {
      await endTurnHistory(dir, undefined, turn.turnId, { how: 'interrupted', files: false, deadline: ctx.deadline, log: shadowLog });
    }
  }
  let linked: string[] = [];
  await lockedOrAnyway(sd, 'ending the turn', shadowLog, () =>
    updateState(sd, (cur) => {
      if (!goesOn(cur)) return false;
      const next = closeTurn(cur, { sd, projectDir, sessionId, startedAt: turnStart(cur, sessionId), how: 'interrupted' });
      linked = linksOf(cur, sessionId); // stay recorded: the session's next prompt (it can be resumed) treats them as after Esc
      const calls = filterCalls(next.calls, (w) => w.sessionId !== sessionId);
      const lost = Object.keys(cur.calls ?? {}).length - Object.keys(calls).length;
      shadowLog(`the session ended during a turn${next.running ? '; another turn is still open' : ''}${lost > 0 ? `; shell changes of ${plural(lost, 'open call')} were not recorded` : ''}`);
      return { ...next, calls };
    }),
  );
  for (const dir of linked) {
    try {
      await markDropped(ctx, dir, turnOf(sessionId, st.turns?.[sessionId]));
      const wait = Math.max(0, Math.min(LOCK_WAIT_MS, ctx.deadline - Date.now()));
      if ((await withSnapshotLock(dir, async () => (await releaseFrom(dir, sd, sessionId), true), wait)) === undefined) await releaseFrom(dir, sd, sessionId);
    } catch (e) {
      shadowLog(`unlock failed (${dir}): ${(e as Error)?.message ?? String(e)}`);
    }
  }
}

/** A tool call shows that its session is alive (`seenAt`, at most once a minute). Never throws: the capture must go on. */
async function touchSession(sd: string, sessionId: string | undefined, shadowLog: (m: string) => void): Promise<void> {
  if (!sessionId) return;
  try {
    if (!touchTurn(await readState(sd), sessionId, Date.now())) return; // the usual case; decided again under the lock
    await withSnapshotLock(sd, () => updateState(sd, (st) => touchTurn(st, sessionId, Date.now())), TOUCH_WAIT_MS);
  } catch (e) {
    shadowLog(`sign of life not written: ${(e as Error)?.message ?? String(e)}`);
  }
}

/** Run `fn` under `dir`'s lock; if the lock stays busy, log and run it anyway (used where skipping would be worse). */
async function lockedOrAnyway(dir: string, what: string, shadowLog: (m: string) => void, fn: () => Promise<void>): Promise<void> {
  if ((await withSnapshotLock(dir, async () => (await fn(), true), LOCK_WAIT_MS)) === undefined) {
    shadowLog(`snapshot lock busy; ${what} without it`);
    await fn();
  }
}

/**
 * Capture-time span (epoch ms, inclusive) of this session's changes in one other folder. A prompt with a session id keeps
 * its copies there by id, whenever they were captured; the span chooses the copies only for a prompt without one.
 */
interface KeepWindow {
  from: number;
  to: number;
  /** This session's own turn start (`prevTurn.startedAt`): a folder whose `turnStartedAt` equals it was last locked by that turn. */
  own: number;
}

/**
 * Other folders whose pending changes this session made in its previous, finished turn, with when: only `prevTurn`
 * (recorded at Stop; `starts` widens a folder carried over from an interrupted turn). `linked` left over at
 * UserPromptSubmit means that turn never reached Stop (Esc): those folders get no window here (unlock only, see `carry`).
 */
export function linkedKeepWindows(st: ReviewState): Map<string, KeepWindow> {
  const out = new Map<string, KeepWindow>();
  const pt = st.prevTurn;
  for (const dir of pt?.linked ?? []) out.set(dir, { from: Math.min(pt!.starts?.[dir] ?? pt!.startedAt, pt!.startedAt), to: pt!.endedAt, own: pt!.startedAt });
  return out;
}

/**
 * At UserPromptSubmit: the interrupted turn's leftover links (and any older carry) to remember until the next Stop.
 * Undefined when nothing is left over, or when the interrupted turn has no recorded start (then unlock only).
 */
export function nextCarry(st: ReviewState, sessionId?: string): ReviewState['carry'] {
  const begun = startOf(st, sessionId);
  const stale = begun ? linksOf(st, sessionId) : [];
  const dirs = [...new Set([...(st.carry?.linked ?? []), ...stale])];
  if (dirs.length === 0) return undefined;
  const starts = [st.carry?.startedAt, stale.length > 0 ? begun : undefined].filter((t): t is number => typeof t === 'number');
  return { linked: dirs, startedAt: Math.min(...starts) };
}

/** The earlier of two capture-time limits (undefined: no limit). */
function earlier(a: number | undefined, b: number | undefined): number | undefined {
  return a === undefined ? b : b === undefined ? a : Math.min(a, b);
}

/** A session that changed the file of this copy still needs it: its turn since then is open or did not end normally. When in doubt: true. */
async function stillNeeded(file: string, rec: Partial<BaselineRecord>): Promise<boolean> {
  try {
    for (const c of await readChanges(file, rec.capturedAt ?? '')) {
      const t = await readTurn(c.home, c.id); // read after the note, so it is not older than the note
      if (t === 'unreadable') return true;
      const since = t && unfinishedFrom(t);
      if (since !== undefined && c.turn >= since) return true;
    }
    return false;
  } catch {
    return true;
  }
}

function autoKeptLine(n: number): string {
  return `auto-kept ${n} pending file(s) from the previous prompt`;
}

/**
 * UserPromptSubmit, under the session folder's lock: keep the pending changes of this session (id) that are not from an
 * unfinished turn of its own (Esc, an API error, a crash, a prompt during the turn): those stay pending and roll into
 * the new review until a turn ends normally. Another session's copies stay, and so do copies without an id (made before
 * 0.6.0). A prompt without a session id treats every copy alike, by the folder's running turn. No recorded start: keep
 * nothing.
 * While a shell call of another session is open, what was captured since it began waits for a later prompt: that call's
 * diff would only find those files again and show them as the other session's changes. A copy that an unfinished turn of
 * any session needs (stillNeeded) waits too.
 */
async function autoKeepSession(sd: string, deadline: number, shadowLog: (m: string) => void, sessionId?: string): Promise<void> {
  try {
    const st = await readState(sd);
    const own = pendingSince(st, sessionId); // without a session id: the folder's
    const folder = pendingSince(st);
    if (folder !== undefined) {
      const who = st.lockedBy ? ` (session ${st.lockedBy})` : '';
      if (own === 0) {
        shadowLog(`a turn is still running here${who} with no recorded start; pending changes were not auto-kept`);
        return;
      }
      shadowLog(`a turn is still running here${who}; its changes stay pending`);
    } else if (own !== undefined) shadowLog('the previous turn did not end normally; its changes stay pending');
    const rival = rivalCall(st.calls, st.turns, sessionId, Date.now())?.startedAt;
    if (rival !== undefined) shadowLog('a shell call of another session is open; changes since it began stay pending for now');
    const since = earlier(own, rival);
    const inTime = since === undefined ? undefined : (t: number | undefined) => t !== undefined && t < since;
    const r = await keepPendingBaselines(sd, { capturedIn: inTime, ownCapturedIn: inTime, neededBy: stillNeeded, deadline, log: shadowLog, sessionId });
    if (r.kept > 0 || r.failed > 0) shadowLog(autoKeptLine(r.kept) + (r.failed > 0 ? `; ${r.failed} could not be kept` : ''));
  } catch (e) {
    shadowLog(`auto-keep failed (${sd}): ${(e as Error)?.message ?? String(e)}`);
  }
}

/**
 * UserPromptSubmit, under `dir`'s lock: keep this session's baselines in another folder it worked in; without a session
 * id, the baselines captured there during `win`. A folder now running a session other than this one is left alone; a
 * turn of the folder's own that began inside the window ends it (its changes are its own). `ownSince`: this session's
 * own copies captured at or after it are from an unfinished turn and stay pending. Returns true when some have to wait for another session (its open shell call, or a
 * file it changed too, see autoKeepSession): the folder has to be looked at again.
 */
async function autoKeepLinked(dir: string, sd: string, win: KeepWindow, deadline: number, shadowLog: (m: string) => void, sessionId?: string, ownSince?: number): Promise<boolean> {
  try {
    const st = await readState(dir);
    if (st.running && st.lockedBy !== sd) {
      shadowLog(`auto-keep skipped for ${dir}: in use by another session`);
      return false;
    }
    const rival = rivalCall(st.calls, { ...st.turns, ...(await readState(sd)).turns }, sessionId, Date.now())?.startedAt;
    const since = earlier(ownSince, rival);
    let to = rival === undefined ? win.to : Math.min(win.to, rival - 1);
    // A later turn start here ends the window, unless it is this session's own turn (a carried folder edited again).
    if (st.lockedBy !== sd && st.turnStartedAt && st.turnStartedAt > win.from && st.turnStartedAt !== win.own) to = Math.min(to, st.turnStartedAt - 1);
    if (!sessionId && to < win.from) return rival !== undefined; // an empty window, and no id to keep copies by
    const capturedIn = (t: number | undefined) => t !== undefined && t >= win.from && t <= to;
    const ownCapturedIn = since === undefined ? undefined : (t: number | undefined) => t !== undefined && t < since;
    let held = false;
    const neededBy = async (file: string, rec: Partial<BaselineRecord>) => {
      const needed = await stillNeeded(file, rec);
      held ||= needed;
      return needed;
    };
    const r = await keepPendingBaselines(dir, { capturedIn, ownCapturedIn, neededBy, deadline, log: shadowLog, sessionId });
    if (r.kept > 0 || r.failed > 0) {
      const tail = r.failed > 0 ? `; ${r.failed} could not be kept` : '';
      shadowLog(`${autoKeptLine(r.kept)} in ${readRootMarker(dir).projectDir ?? dir}${tail}`);
      await log(dir, 'UserPromptSubmit', `${autoKeptLine(r.kept)} (session ${sd})${tail}`); // also in that folder's own log
    }
    return rival !== undefined || held;
  } catch (e) {
    shadowLog(`auto-keep failed (${dir}): ${(e as Error)?.message ?? String(e)}`);
    return false;
  }
}

/** Every event the settings entries can name (HookEvent in install/settings.ts). */
const EVENTS = new Set(['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'Stop', 'Interrupt', 'StopFailure', 'SessionEnd']);

/** `launchedAt`: when Claude Code started this hook, epoch ms (the process start in the bundled hook). */
export async function runHook(argv: string[], stdinText: string, env: NodeJS.ProcessEnv, launchedAt: number = Date.now()): Promise<void> {
  // Windows looks for a program in the current folder first, which is the project: a `git.exe` in it would run.
  // Set for this process before it starts anything; what it starts inherits it.
  process.env.NoDefaultCurrentDirectoryInExePath = '1';
  let storageDir: string | undefined;
  const idx = argv.indexOf('--claude-review');
  const event = (idx >= 0 ? argv[idx + 1] : undefined) ?? '(none)';
  const runDeadline = Date.now() + (event === 'Interrupt' ? INTERRUPT_BUDGET_MS : event === 'SessionEnd' ? SESSION_END_BUDGET_MS : RUN_BUDGET_MS);
  try {
    let json: Record<string, unknown> | undefined;
    let parseError: string | undefined;
    try {
      const parsed: unknown = JSON.parse(stdinText);
      if (parsed && typeof parsed === 'object') json = parsed as Record<string, unknown>;
      else parseError = 'stdin is not a JSON object';
    } catch (e) {
      parseError = `bad JSON: ${(e as Error).message}`;
    }

    const projectDir = str(env.CLAUDE_PROJECT_DIR) ?? str(json?.cwd);
    const sessionId = str(json?.session_id);
    if (projectDir) storageDir = storageDirFor(projectDir, env);

    if (!EVENTS.has(event)) {
      await log(storageDir, event, `unknown event`);
      return;
    }
    if (!projectDir || !storageDir) return;

    // Messages from the shadow module are flushed before runHook returns: the bundled entry calls
    // process.exit(0) right after, which would drop fire-and-forget writes.
    const pending: Promise<void>[] = [];
    const shadowLog = (m: string) => void pending.push(log(storageDir, event, m));
    const flush = () => Promise.all(pending);
    const sd: string = storageDir;
    const ctx: Ctx = { env, shadowLog, deadline: runDeadline, sessionId, sd, turns: new Map(), missed: new Map() };
    const starts = event === 'UserPromptSubmit' || event === 'PreToolUse'; // the events that may create the folder
    for (const m of protectStorage(storageRoot(env), [sd], { create: starts })) shadowLog(m);
    if (starts) await touchLastUsed(sd);

    if (event === 'UserPromptSubmit') {
      shadowLog(`projectDir=${projectDir}`);
      const st0 = await readState(sd);
      const prompt = cutPrompt(str(json?.prompt) ?? '');
      const limits = await historyLimits(sd);
      // Calls of the previous turn that nobody closed are dropped by the reset below: their changes are not recorded.
      if (sessionId && Object.values(st0.calls ?? {}).some((w) => w.sessionId === sessionId)) {
        missed(ctx, sd, projectDir);
        await writeMissed(ctx);
        ctx.turns.clear();
      }
      try {
        // Editor saves belong to the call that is about to run, or to one of another session that still runs.
        // Another chat at work also needs the saves since its turn began: they tell which files hold the user's edits.
        const alive = dropDeadTurns(st0, Date.now(), sessionId);
        const busy = Object.entries(alive.turns ?? {}).some(([id, t]) => id !== sessionId && t.open) || (st0.running && !!st0.lockedBy && st0.lockedBy !== sd);
        if (!busy && Object.keys(othersCalls(st0.calls, st0.turns, sessionId, Date.now())).length === 0) clearUserSaves(sd);
      } catch (e) {
        shadowLog(`clearing user saves failed: ${(e as Error)?.message ?? String(e)}`);
      }
      const keepBy = Math.min(runDeadline - UNLOCK_RESERVE_MS, Date.now() + AUTO_KEEP_BUDGET_MS);
      // Auto-keep (always on, like Cursor): every change still pending from earlier prompts is kept, so the review shows
      // only this prompt's changes. Other folders: only what this session captured there in its previous turn.
      const windows = linkedKeepWindows(st0);
      let carry = nextCarry(st0, sessionId);
      const leftover = linksOf(st0, sessionId);
      if (carry && leftover.length > 0) shadowLog(`the previous turn did not reach Stop; changes it made in ${plural(leftover.length, 'other folder')} stay pending until the next prompt after a normal Stop`);
      /** Under `dir`'s lock: apply its history limits, keeping every turn that may still run. */
      const trim = async (dir: string): Promise<void> => {
        const limits = await historyLimits(dir);
        if (!limits.known) return; // the defaults may be far below what the user set
        const running = new Set<string>();
        const own = await readState(dir);
        const states = [own, await readState(sd), ...(own.lockedBy && own.lockedBy !== sd ? [await readState(own.lockedBy)] : [])];
        for (const st of states) {
          for (const [id, t] of Object.entries(st.turns ?? {})) if (t.open) running.add(turnIdOf(historyStart(t), id));
        }
        await trimHistory(dir, { ...limits, running, deadline: keepBy, log: shadowLog });
      };
      for (const dir of new Set([...windows.keys(), ...leftover])) {
        const win = windows.get(dir);
        try {
          const unlock = () => releaseFrom(dir, sd, sessionId); // left over from a turn whose Stop never ran
          const done = await withSnapshotLock(dir, async () => {
            if (win && (await autoKeepLinked(dir, sd, win, keepBy, shadowLog, sessionId, sessionId ? pendingSince(st0, sessionId) : undefined))) {
              carry = { linked: [...new Set([...(carry?.linked ?? []), dir])], startedAt: Math.min(carry?.startedAt ?? win.from, win.from) };
            }
            await markDropped(ctx, dir, turnOf(sessionId, sessionId ? st0.turns?.[sessionId] : undefined));
            await unlock();
            await trim(dir);
            return true;
          }, Math.max(0, Math.min(LOCK_WAIT_MS, keepBy - Date.now()))); // all folders' waits stay inside the keep budget
          if (done === undefined) {
            if (win) shadowLog(`snapshot lock busy or keep budget spent (${dir}); its pending changes were not auto-kept`);
            await unlock();
          }
        } catch (e) {
          shadowLog(`unlock failed (${dir}): ${(e as Error)?.message ?? String(e)}`);
        }
      }
      // Under its own lock: a linked session's read-modify-write must not restore old lock fields over the reset.
      // openTurn: a turn of this session that is still open never ended normally, so its start is remembered. The turns of
      // other sessions stay, with their windows and links; a crashed one becomes interrupted.
      const reset = async (prior: ReviewState): Promise<number> => {
        const now = Date.now();
        const text = limits.maxTurns > 0 ? prompt : undefined;
        const { turns, unfinishedSince } = sessionId ? dropDeadTurns(openTurn(prior, sessionId, now, text), now, sessionId) : { turns: prior.turns, unfinishedSince: pendingSince(prior) };
        const calls = othersCalls(prior.calls, turns, sessionId, now);
        await writeState(sd, { running: true, turnStartedAt: now, carry, turns, unfinishedSince, calls, linked: claimedLinks(turns) }); // also clears any old snapshot, own windows and links, and prevTurn
        return now;
      };
      const resetDone = await withSnapshotLock(sd, async () => {
        const prior = await readState(sd);
        await autoKeepSession(sd, keepBy, shadowLog, sessionId); // before the reset: the extension never sees this turn lock up with old changes
        await reset(prior);
        await trim(sd);
        return true;
      }, LOCK_WAIT_MS);
      if (resetDone === undefined) {
        // Never delete baselines without the folder's lock: the fallback only resets.
        shadowLog('snapshot lock busy; reset without it; pending changes were not auto-kept');
        const startedAt = await reset(await readState(sd));
        // The holder can be a late Interrupt hook that had read the state just before this write and wrote it back just
        // after. It then frees the lock at once, so look again; a holder that is still busy will see this turn.
        if (sessionId) {
          await withSnapshotLock(sd, async () => {
            const cur = await readState(sd);
            if (turnStart(cur, sessionId) !== startedAt) await reset(cur);
          }, RECHECK_WAIT_MS);
        }
      }
      await flush();
      return;
    }
    if (event === 'SessionEnd') {
      await endSession(sd, projectDir, ctx);
      await flush();
      return;
    }
    if (event === 'Stop' || event === 'Interrupt' || event === 'StopFailure') {
      const stopState = await readState(sd);
      const end: Ending = { sd, projectDir, sessionId, startedAt: sessionId ? turnStart(stopState, sessionId) : 0, how: event === 'Stop' ? 'finished' : 'interrupted' };
      if (end.how === 'interrupted') {
        // Without a session the turn cannot be marked as interrupted, and unlocking alone would let the next prompt keep it.
        if (!sessionId) shadowLog('no session_id; the turn stays open');
        // Claude Code does not wait for these hooks: the next prompt can be recorded before this one has read the state.
        else if (end.startedAt > launchedAt) shadowLog('a new prompt was recorded first; nothing to end');
        if (!sessionId || end.startedAt > launchedAt) {
          await flush();
          return;
        }
      }
      // Taken now: what this run records must not move to a turn that begins while it works.
      const turn = turnOf(sessionId, sessionId ? stopState.turns?.[sessionId] : undefined);
      if (turn) ctx.turns.set(turn.sessionId, turn);
      end.turnId = turn?.turnId;
      const linked = linksOf(stopState, sessionId);
      const stopBy = runDeadline - UNLOCK_RESERVE_MS;
      // The session's linked list stays recorded until every linked folder is done, so a hook killed mid-way
      // leaves it for the next UserPromptSubmit to clean up.
      const had = await finishFolder(sd, projectDir, true, ctx, share(stopBy, 1 + linked.length), end);
      for (let i = 0; i < linked.length; i++) {
        const dir = linked[i];
        await finishFolder(dir, readRootMarker(dir).projectDir, true, ctx, share(stopBy, linked.length - i), end);
      }
      const carried = stopState.carry;
      if (linked.length > 0 || carried) {
        try {
          // The links (plus folders carried over from an interrupted turn) become prevTurn: the next UserPromptSubmit
          // auto-keeps what was captured in those folders. After an interrupted turn they are carried on instead.
          const startedAt = startOf(stopState, sessionId) ?? carried?.startedAt;
          let prevTurn: ReviewState['prevTurn'];
          if (end.how === 'interrupted') {
            // nothing to keep yet
          } else if (startedAt) {
            prevTurn = { linked: [...new Set([...linked, ...(carried?.linked ?? [])])], startedAt, endedAt: Date.now() };
            if (carried) prevTurn.starts = Object.fromEntries(carried.linked.map((d) => [d, carried.startedAt]));
          } else shadowLog('no turn start recorded; changes in linked folders will not be auto-kept');
          await lockedOrAnyway(sd, 'clearing links', shadowLog, () =>
            updateState(sd, (cur) => {
              if (!sameTurn(cur, end)) return false; // the new prompt has read the links itself
              const st = cur.lockedBy && cur.running ? cur : closeTurn(cur, end); // another session locked this folder meanwhile: keep its lock
              return { ...dropLinks(st, sessionId), ...(end.how === 'interrupted' ? { carry: nextCarry(stopState, sessionId) } : { carry: undefined, prevTurn }) };
            }),
          );
        } catch (e) {
          shadowLog(`clearing links failed: ${(e as Error)?.message ?? String(e)}`);
        }
      }
      // Folders the turn edited without linking them (another session was busy there) have history of it too.
      if (end.turnId) {
        const done = new Set([sd, ...linked].map((d) => path.resolve(d)));
        for (const dir of await foldersWithTurn(storageRoot(env), end.turnId)) {
          if (done.has(path.resolve(dir))) continue;
          await lockedOrAnyway(dir, 'ending the turn', shadowLog, async () => endHistory(dir, await projectOf(dir), ctx, end, stopBy));
        }
      }
      await releaseStrays(sd, ctx, stopBy);
      await writeMissed(ctx);
      // Only when nothing runs here; not after an interruption: the next prompt may come at any moment.
      const st = await readState(sd);
      if (had && end.how === 'finished' && !st.running && !st.calls) await maybeGc(projectDir, sd, { log: shadowLog }).catch(() => {});
      await flush();
      return;
    }

    if (!json) return await log(storageDir, event, parseError ?? 'no input');
    const tool = str(json.tool_name);
    await touchSession(sd, sessionId, shadowLog);
    if (isWindowed(tool)) {
      const input = (json.tool_input ?? {}) as Record<string, unknown>;
      let key = str(json.tool_use_id);
      if (event === 'PreToolUse') {
        if (!key) {
          key = `gen-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
          shadowLog(`no tool_use_id; using ${key}`);
        }
        if ((await readState(sd)).running) {
          if (await trackBash(sd)) await openWindows(projectDir, sd, key, input.run_in_background === true, ctx);
          else missed(ctx, sd, projectDir);
        }
      } else if (key) {
        // PostToolUse, or PostToolUseFailure (a failed, interrupted or timed-out call): handled the same, so a failed call
        // does not leave its window open until Stop. Closed even when trackBash was switched off meanwhile: no window
        // should wait for Stop for nothing.
        const linked = linksOf(await readState(sd), sessionId);
        await closeWindowIn(sd, projectDir, key, { ...ctx, deadline: share(runDeadline, 1 + linked.length) });
        for (let i = 0; i < linked.length; i++) {
          const dir = linked[i];
          const proj = readRootMarker(dir).projectDir;
          if (!proj) {
            shadowLog(`no project dir for linked ${dir}; window ${key} left for Stop`);
            continue;
          }
          await closeWindowIn(dir, proj, key, { ...ctx, deadline: share(runDeadline, linked.length - i) }, sd);
        }
      } else shadowLog(`${event} without tool_use_id; window left for Stop`);
      await writeMissed(ctx);
      await flush();
      return;
    }
    if (event !== 'PreToolUse') return;
    if (!tool || !TRACKED_TOOLS.has(tool)) return;
    const input = (json.tool_input ?? {}) as Record<string, unknown>;
    const file = str(input.file_path) ?? str(input.notebook_path);
    if (!file) return await log(storageDir, event, `${tool}: no file path`);
    const route = routeFor(projectDir, file, env);
    if (route && !sameDir(route.root, projectDir)) {
      // Edit lands in another open folder: lock that folder's review for the turn and remember to unlock it at Stop.
      const ownerDir = storageDirFor(route.root, env);
      const o0 = await readState(ownerDir);
      if (!(o0.running && o0.lockedBy !== sd)) {
        const linked = await withSnapshotLock(sd, async () => (await addLinked(sd, ownerDir, sessionId), true)); // link first, so Stop always finds it
        if (linked === undefined) shadowLog('snapshot lock busy; routed edit not linked');
        else {
          const locked = await withSnapshotLock(ownerDir, async () => {
            const o = await readState(ownerDir);
            if (o.running && o.lockedBy !== sd) return; // its own live session (or another's): leave its state alone
            if (!(await readState(sd)).running) return; // late: the session already stopped
            const turnStartedAt = startOf(await readState(sd), sessionId);
            await updateState(ownerDir, (cur) => {
              cur.running = true;
              cur.lockedBy = sd;
              if (turnStartedAt) cur.turnStartedAt = turnStartedAt;
            });
            return true;
          });
          if (locked === undefined) shadowLog('snapshot lock busy; routed edit not locked');
        }
      }
    }
    try {
      await captureEdit(projectDir, file, sd, route && storageDirFor(route.root, env), route?.relPath ?? '', ctx);
    } finally {
      // Also when the pending copy failed: the edit goes ahead, and the history must have its own copy or say it has not.
      if (route && !isProbeFile(route.relPath)) {
        const dir = storageDirFor(route.root, env);
        const turn = await historyTurn(ctx, dir, sessionId);
        if (turn) await copyBeforeEdit(dir, route.root, turn, route.relPath, shadowLog);
      }
      await flush();
    }
  } catch (e) {
    await log(storageDir, event, `error: ${(e as Error)?.message ?? String(e)}`);
  }
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * True when the tolerant loader (`node -e` in the hook command) required this very file: the loader sets
 * CLAUDE_REVIEW_LOADER and passes our path as argv[1]. The flag alone is not enough, because child processes inherit
 * it and other bundles (uninstall.js) contain this code: the running file must be hook.js and be the one named in argv.
 * The flag is removed before the hook starts, so git and other children never see it.
 */
function startedByLoader(): boolean {
  if (process.env.CLAUDE_REVIEW_LOADER !== '1' || typeof __filename !== 'string' || !process.argv[1]) return false;
  try {
    // require() reports the real path, argv[1] may go through a junction or symlink: compare real paths
    const real = (p: string): string => {
      try {
        return nodeFs.realpathSync.native(p);
      } catch {
        return path.resolve(p);
      }
    };
    const same = (a: string, b: string): boolean => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
    if (path.basename(__filename).toLowerCase() !== 'hook.js' || !same(real(process.argv[1]), real(__filename))) return false;
  } catch {
    // the comparison itself failed: the flag, the name and require() by the loader are enough
    if (path.basename(__filename).toLowerCase() !== 'hook.js') return false;
  }
  delete process.env.CLAUDE_REVIEW_LOADER;
  return true;
}

if (typeof require !== 'undefined' && (require.main === module || startedByLoader())) {
  (async () => {
    try {
      await runHook(process.argv.slice(2), await readStdin(), process.env, Math.floor(performance.timeOrigin));
    } catch {
      // never break Claude
    }
    process.exit(0);
  })();
}
