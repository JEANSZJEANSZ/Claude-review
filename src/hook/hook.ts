// Hook input contract verified against https://code.claude.com/docs/en/hooks
// (docs.claude.com redirects there): stdin JSON carries tool_name, tool_input, cwd;
// env CLAUDE_PROJECT_DIR is exported to command hooks; settings shape is
// hooks.<Event>[].matcher + .hooks[].{type:"command",command}. matcher is ignored
// for UserPromptSubmit/Stop. tool_input.notebook_path (NotebookEdit) could not be
// confirmed from the fetched part of the page; handled defensively.
import * as nodeFs from 'node:fs';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { liveRoot, normalizeProjectDir, readRootMarker, storageDirFor } from '../shared/paths';
import { birthtimeReliable } from './birthtime';
import { captureBaseline, routeFor } from './capture';
import type { CallWindow, ReviewState } from '../shared/types';
import { keepPendingBaselines } from '../shared/keep';
import { plural } from '../shared/plural';
import { appendNotice, isRecentDuplicate } from './notices';
import type { ShadowOptions } from './shadow';
import { SNAPSHOT_BUDGET_MS, diffSinceSnapshot, fillBaselinesFromSnapshot, maybeGc, noteAddSkips, scanNestedRepos, snapshotAll, withSnapshotLock } from './shadow';
import { readState, updateState, writeState } from './state';
import { clearUserSaves, editorSaveSkip, readUserSaves } from './userSaves';

const TRACKED_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
/** MCP tools that probably change files; they get a snapshot window like a shell call. */
const MCP_FILE_RE = /write|edit|create|move|rename|delete|file|patch/i;
/** One hook run's overall budget: Claude waits on every hook run, and a run killed mid-way leaves locks and windows behind. */
const RUN_BUDGET_MS = 45000;
/** Below this much time left, optional folders/windows are skipped (and logged). */
const MIN_SLICE_MS = 2000;
/** Stop keeps this much back for the unlock writes. */
const UNLOCK_RESERVE_MS = 3000;
/** Pre/Post wait for a LIVE lock holder up to this long (a holder may be mid-snapshot), never past the run's budget. */
const CALL_LOCK_WAIT_MS = 15000;
/** UserPromptSubmit / routed-edit lock wait. */
const LOCK_WAIT_MS = 5000;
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
async function addLinked(sessionDir: string, linkedDir: string): Promise<void> {
  await updateState(sessionDir, (st) => {
    const linked = st.linked ?? [];
    if (linked.includes(linkedDir)) return false;
    st.linked = [...linked, linkedDir];
  });
}

/** Other open folders (from root.json) that are tracked and not busy with a session of their own. Unlocked peek; rechecked under each folder's lock. */
async function siblingTargets(projectDir: string, sessionDir: string, env: NodeJS.ProcessEnv): Promise<{ proj: string; dir: string }[]> {
  const self = normalizeProjectDir(projectDir);
  const out: { proj: string; dir: string }[] = [];
  for (const sib of (liveRoot(sessionDir)?.siblings ?? [])) {
    if (normalizeProjectDir(sib) === self) continue;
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
function oldestOf(calls: Record<string, CallWindow> | undefined): CallWindow | undefined {
  let best: CallWindow | undefined;
  for (const w of Object.values(calls ?? {})) if (!best || w.startedAt < best.startedAt) best = w;
  return best;
}

interface Ctx {
  env: NodeJS.ProcessEnv;
  shadowLog: (m: string) => void;
  /** Absolute epoch-ms end of this hook run's budget. */
  deadline: number;
  /** The hook input's `session_id`, stamped on every baseline this run writes. */
  sessionId?: string;
  /** Creation-time probe answers of this run, by folder: probed at most once each. */
  birth?: Map<string, boolean>;
}

/** Whether the creation time can be trusted in `projectDir` (probed once per folder and run; the probe itself caches per device). */
async function birthOf(ctx: Ctx, projectDir: string): Promise<boolean> {
  const memo = (ctx.birth ??= new Map<string, boolean>());
  let v = memo.get(projectDir);
  if (v === undefined) {
    v = await birthtimeReliable(projectDir);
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
    notice: noticeWriter(projectDir, dir, ctx.shadowLog),
  };
}

/** The `notice` callback for one folder: appends to its notices.json; a failed write is only logged. */
function noticeWriter(projectDir: string, dir: string, shadowLog: (m: string) => void): NonNullable<ShadowOptions['notice']> {
  return (kind, message) => {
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
    if (!snap) return false;
    // startedAt right after the snapshot, inside the lock: window order then equals snapshot order.
    const win: CallWindow = { ...(snap.tree ? { tree: snap.tree } : {}), nested: snap.nested, repos: snap.repos, scan: snap.scan, startedAt: Date.now(), background };
    let wrote = false;
    await updateState(sd, (st) => {
      if (!st.running) return false; // a late Pre (Stop already ran) writes nothing
      st.calls = { ...(st.calls ?? {}), [key]: win };
      wrote = true;
    });
    if (!wrote) return false;
    for (const s of sibs) await addLinked(sd, s.dir); // before locking them, so Stop always finds them
    shadowLog(`window ${key} opened in ${Date.now() - t0} ms; ${Object.keys((await readState(sd)).calls ?? {}).length} open`);
    return true;
  }, callWait(ctx.deadline));
  if (linkedOk === undefined) {
    shadowLog('snapshot lock busy; call not windowed');
    // No window means Post and Stop have nothing to diff against: tell the user instead of missing the changes silently.
    const msg = 'the folder was busy (for example Compact Storage); shell changes of a call may not be recorded';
    if (!isRecentDuplicate(sd, 'fill-incomplete', msg)) noticeWriter(projectDir, sd, shadowLog)('fill-incomplete', msg); // one per minute, not one per call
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
        const turnStartedAt = (await readState(sd)).turnStartedAt;
        const win: CallWindow = { ...(snap.tree ? { tree: snap.tree } : {}), nested: snap.nested, repos: snap.repos, scan: snap.scan, startedAt: Date.now(), background };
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
 * Close window `key` of one folder under that folder's lock: diff against the OLDEST open window there (changes since
 * then all happened inside some open call), then delete only this call's own window. A background window stays open.
 * Two passes when this call's own window is newer than the oldest: the first skips editor saves since the oldest
 * window's start, the second diffs against this call's own pre-call tree and skips only saves since its own start. A
 * file you saved after the oldest window opened and this call then changed gets your saved content as its baseline.
 */
async function closeWindowIn(dir: string, projectDir: string, key: string, ctx: Ctx, expectLockedBy?: string): Promise<void> {
  const { shadowLog } = ctx;
  try {
    const r = await withSnapshotLock(dir, async () => {
      const st = await readState(dir);
      if (expectLockedBy !== undefined && st.lockedBy !== expectLockedBy) return true;
      const win = st.calls?.[key];
      if (win?.background) return true; // closed at Stop
      // A call without a window of its own (its Pre was not windowed) still diffs against the oldest open window.
      const base = oldestOf(st.calls);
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
        complete = (await diffSinceSnapshot(projectDir, dir, base, { ...(await snapshotOpts(projectDir, dir, ctx, own ? share(ctx.deadline, 2) : ctx.deadline)), skip, addSkips })).complete;
        if (own) {
          // Existing baselines win, so this only adds paths the first pass skipped as saved since the oldest window.
          const ownSkip = editorSaveSkip(saves, own.startedAt, shadowLog);
          const r = await diffSinceSnapshot(projectDir, dir, own, { ...(await snapshotOpts(projectDir, dir, ctx, ctx.deadline)), skip: ownSkip, addSkips });
          complete = complete && r.complete;
        }
        noteAddSkips({ addSkips, birthtimeReliable: await birthOf(ctx, projectDir), notice: noticeWriter(projectDir, dir, shadowLog) });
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

/**
 * Stop-time work for one folder: close its open windows oldest-first, then a 0.3.x turn snapshot if present, then
 * always unlock it. `ownedBy`: only act when the folder was locked by that session. `keepLinked`: stays recorded in the
 * unlocked state. `deadline` bounds the closing work; the unlock does not depend on it.
 */
async function finishFolder(
  dir: string,
  projectDir: string | undefined,
  fill: boolean,
  shadowLog: (m: string) => void,
  deadline: number,
  ownedBy?: string,
  keepLinked?: string[],
  sessionId?: string,
): Promise<boolean> {
  let had = false;
  try {
    const work = async (): Promise<true> => {
      const st = await readState(dir);
      if (ownedBy !== undefined && st.lockedBy !== ownedBy) return true; // someone else's lock or session
      const windows = Object.entries(st.calls ?? {}).sort((x, y) => x[1].startedAt - y[1].startedAt);
      const legacy = !!(st.snapshot || st.nestedSnapshots);
      had = windows.length > 0 || legacy;
      if (!fill || !projectDir || !had) return true;
      let left = windows.length + (legacy ? 1 : 0);
      const saves = readUserSaves(dir);
      const addSkips = new Set<string>(); // shared by every window and the legacy fill: one guard notice per Stop run
      const reliable = await birthtimeReliable(projectDir);
      for (const [key, w] of windows) {
        if (deadline - Date.now() < MIN_SLICE_MS) {
          shadowLog(`out of time: window ${key} not closed`);
        } else {
          try {
            const skip = editorSaveSkip(saves, w.startedAt, shadowLog);
            const r = await diffSinceSnapshot(projectDir, dir, w, { log: shadowLog, sessionId, birthtimeReliable: reliable, deadline: share(deadline, left), skip, notice: noticeWriter(projectDir, dir, shadowLog), addSkips });
            if (!r.complete) {
              shadowLog(`stop: window ${key} closed incomplete`); // the turn is over: dropped either way
              noticeWriter(projectDir, dir, shadowLog)('fill-incomplete', 'some shell changes could not be recorded before the turn ended');
            }
          } catch (e) {
            shadowLog(`stop window error (${key}): ${(e as Error)?.message ?? String(e)}`);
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
        await fillBaselinesFromSnapshot(projectDir, dir, st.snapshot, { log: shadowLog, sessionId, birthtimeReliable: reliable, deadline, notice: noticeWriter(projectDir, dir, shadowLog), addSkips }, st.nestedSnapshots ?? {}, repos, scan);
      }
      noteAddSkips({ addSkips, birthtimeReliable: reliable, notice: noticeWriter(projectDir, dir, shadowLog) });
      return true;
    };
    // A busy lock at Stop means another hook is mid-way: do not wait it out, and never skip the unlock.
    if ((await withSnapshotLock(dir, work)) === undefined) {
      shadowLog(`snapshot lock busy at Stop (${dir}); closing without it`);
      await work();
    }
  } catch (e) {
    shadowLog(`stop fill error (${dir}): ${(e as Error)?.message ?? String(e)}`);
  } finally {
    try {
      if (ownedBy === undefined || (await readState(dir)).lockedBy === ownedBy) await writeState(dir, { running: false, linked: keepLinked }); // must always unlock, before any optional work
    } catch (e) {
      shadowLog(`unlock failed (${dir}): ${(e as Error)?.message ?? String(e)}`);
    }
  }
  return had;
}

/** Run `fn` under `dir`'s lock; if the lock stays busy, log and run it anyway (used where skipping would be worse). */
async function lockedOrAnyway(dir: string, what: string, shadowLog: (m: string) => void, fn: () => Promise<void>): Promise<void> {
  if ((await withSnapshotLock(dir, fn, LOCK_WAIT_MS)) === undefined) {
    shadowLog(`snapshot lock busy; ${what} without it`);
    await fn();
  }
}

/**
 * Capture-time span (epoch ms, inclusive) of this session's changes in one other folder.
 * Remove in 0.8.0 (copies without sessionId): KeepWindow.own, prevTurn windows and carry below.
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
 * Remove in 0.8.0 (copies without sessionId).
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
 * Remove in 0.8.0 (copies without sessionId).
 */
export function nextCarry(st: ReviewState): ReviewState['carry'] {
  const stale = st.turnStartedAt ? st.linked ?? [] : [];
  const dirs = [...new Set([...(st.carry?.linked ?? []), ...stale])];
  if (dirs.length === 0) return undefined;
  const starts = [st.carry?.startedAt, stale.length > 0 ? st.turnStartedAt : undefined].filter((t): t is number => typeof t === 'number');
  return { linked: dirs, startedAt: Math.min(...starts) };
}

function autoKeptLine(n: number): string {
  return `auto-kept ${n} pending file(s) from the previous prompt`;
}

/**
 * UserPromptSubmit, under the session folder's lock. Not running (the last turn ended normally): keep every pending
 * change of this session (id) and of id-less 0.4.x copies; another session's copies stay. A turn still marked running
 * (Esc fires no Stop, a prompt during this session's turn, or another session mid-turn): its changes stay pending
 * (they roll into the new review); only copies captured before the oldest unfinished turn began are kept (`unfinishedSince`,
 * else `turnStartedAt`). No recorded start: keep nothing.
 */
async function autoKeepSession(sd: string, deadline: number, shadowLog: (m: string) => void, sessionId?: string): Promise<void> {
  try {
    const st = await readState(sd);
    let capturedIn: ((t: number | undefined) => boolean) | undefined;
    if (st.running) {
      // The oldest turn start since the last normal Stop (0: unknown), so a second interruption cannot free the first's changes.
      const before = st.unfinishedSince ?? st.turnStartedAt;
      if (!before) {
        shadowLog(`a turn is still running here${st.lockedBy ? ` (session ${st.lockedBy})` : ''} with no recorded start; pending changes were not auto-kept`);
        return;
      }
      shadowLog(`a turn is still running here${st.lockedBy ? ` (session ${st.lockedBy})` : ''}; its changes stay pending`);
      capturedIn = (t) => t !== undefined && t < before; // applies to own copies and, remove in 0.8.0, to copies without sessionId
    }
    const r = await keepPendingBaselines(sd, { capturedIn, ownCapturedIn: capturedIn, deadline, log: shadowLog, sessionId });
    if (r.kept > 0 || r.failed > 0) shadowLog(autoKeptLine(r.kept) + (r.failed > 0 ? `; ${r.failed} could not be kept` : ''));
  } catch (e) {
    shadowLog(`auto-keep failed (${sd}): ${(e as Error)?.message ?? String(e)}`);
  }
}

/**
 * UserPromptSubmit, under `dir`'s lock: keep the baselines this session captured in another folder during `win`. A
 * folder now running a session other than this one is left alone; a turn of the folder's own that began inside the
 * window ends it (its changes are its own).
 */
async function autoKeepLinked(dir: string, sd: string, win: KeepWindow, deadline: number, shadowLog: (m: string) => void, sessionId?: string): Promise<void> {
  try {
    const st = await readState(dir);
    if (st.running && st.lockedBy !== sd) {
      shadowLog(`auto-keep skipped for ${dir}: in use by another session`);
      return;
    }
    let to = win.to;
    // A later turn start here ends the window, unless it is this session's own turn (a carried folder edited again).
    if (st.lockedBy !== sd && st.turnStartedAt && st.turnStartedAt > win.from && st.turnStartedAt !== win.own) to = Math.min(to, st.turnStartedAt - 1);
    let capturedIn = (t: number | undefined) => t !== undefined && t >= win.from && t <= to; // remove in 0.8.0 (copies without sessionId)
    if (to < win.from) {
      if (!sessionId) return;
      capturedIn = () => false; // empty window: only this session's own copies (by id)
    }
    const r = await keepPendingBaselines(dir, { capturedIn, deadline, log: shadowLog, sessionId });
    if (r.kept > 0 || r.failed > 0) {
      const tail = r.failed > 0 ? `; ${r.failed} could not be kept` : '';
      shadowLog(`${autoKeptLine(r.kept)} in ${readRootMarker(dir).projectDir ?? dir}${tail}`);
      await log(dir, 'UserPromptSubmit', `${autoKeptLine(r.kept)} (session ${sd})${tail}`); // also in that folder's own log
    }
  } catch (e) {
    shadowLog(`auto-keep failed (${dir}): ${(e as Error)?.message ?? String(e)}`);
  }
}

export async function runHook(argv: string[], stdinText: string, env: NodeJS.ProcessEnv): Promise<void> {
  const runDeadline = Date.now() + RUN_BUDGET_MS;
  let storageDir: string | undefined;
  const idx = argv.indexOf('--claude-review');
  const event = (idx >= 0 ? argv[idx + 1] : undefined) ?? '(none)';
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

    if (event !== 'UserPromptSubmit' && event !== 'PreToolUse' && event !== 'PostToolUse' && event !== 'PostToolUseFailure' && event !== 'Stop') {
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
    const ctx: Ctx = { env, shadowLog, deadline: runDeadline, sessionId };
    if (event === 'UserPromptSubmit' || event === 'PreToolUse') await touchLastUsed(sd);

    if (event === 'UserPromptSubmit') {
      shadowLog(`projectDir=${projectDir}`);
      try {
        clearUserSaves(sd); // editor saves belong to the call that is about to run
      } catch (e) {
        shadowLog(`clearing user saves failed: ${(e as Error)?.message ?? String(e)}`);
      }
      const st0 = await readState(sd);
      const keepBy = Math.min(runDeadline - UNLOCK_RESERVE_MS, Date.now() + AUTO_KEEP_BUDGET_MS);
      // Auto-keep (always on, like Cursor): every change still pending from earlier prompts is kept, so the review shows
      // only this prompt's changes. Other folders: only what this session captured there in its previous turn.
      const windows = linkedKeepWindows(st0);
      const carry = nextCarry(st0);
      if (carry && (st0.linked?.length ?? 0) > 0) shadowLog(`the previous turn did not reach Stop; changes it made in ${plural(st0.linked!.length, 'other folder')} stay pending until the next prompt after a normal Stop`);
      for (const dir of new Set([...windows.keys(), ...(st0.linked ?? [])])) {
        const win = windows.get(dir);
        try {
          const unlock = async () => {
            if ((await readState(dir)).lockedBy === sd) await writeState(dir, { running: false }); // left over from a turn whose Stop never ran
          };
          const done = await withSnapshotLock(dir, async () => {
            if (win) await autoKeepLinked(dir, sd, win, keepBy, shadowLog, sessionId);
            await unlock();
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
      // A folder still running here means the previous turn never ended normally: remember the oldest such start (0: unknown).
      const reset = (prior: ReviewState) => writeState(sd, { running: true, turnStartedAt: Date.now(), carry, ...(prior.running ? { unfinishedSince: prior.unfinishedSince ?? prior.turnStartedAt ?? 0 } : {}) }); // also clears any old snapshot, windows, links and prevTurn
      const resetDone = await withSnapshotLock(sd, async () => {
        const prior = await readState(sd);
        await autoKeepSession(sd, keepBy, shadowLog, sessionId); // before the reset: the extension never sees this turn lock up with old changes
        await reset(prior);
        return true;
      }, LOCK_WAIT_MS);
      if (resetDone === undefined) {
        // Never delete baselines without the folder's lock: the fallback only resets.
        shadowLog('snapshot lock busy; reset without it; pending changes were not auto-kept');
        await reset(await readState(sd));
      }
      await flush();
      return;
    }
    if (event === 'Stop') {
      const stopState = await readState(sd);
      const linked = stopState.linked ?? [];
      const stopBy = runDeadline - UNLOCK_RESERVE_MS;
      // The session's linked list stays recorded until every linked folder is done, so a hook killed mid-way
      // leaves it for the next UserPromptSubmit to clean up.
      const had = await finishFolder(sd, projectDir, true, shadowLog, share(stopBy, 1 + linked.length), undefined, linked, sessionId);
      for (let i = 0; i < linked.length; i++) {
        const dir = linked[i];
        await finishFolder(dir, readRootMarker(dir).projectDir, true, shadowLog, share(stopBy, linked.length - i), sd, undefined, sessionId);
      }
      const carried = stopState.carry;
      if (linked.length > 0 || carried) {
        try {
          // The links (plus folders carried over from an interrupted turn) become prevTurn: the next UserPromptSubmit
          // auto-keeps what was captured in those folders.
          const startedAt = stopState.turnStartedAt ?? carried?.startedAt;
          let prevTurn: ReviewState['prevTurn'];
          if (startedAt) {
            prevTurn = { linked: [...new Set([...linked, ...(carried?.linked ?? [])])], startedAt, endedAt: Date.now() };
            if (carried) prevTurn.starts = Object.fromEntries(carried.linked.map((d) => [d, carried.startedAt]));
          } else shadowLog('no turn start recorded; changes in linked folders will not be auto-kept');
          await lockedOrAnyway(sd, 'clearing links', shadowLog, () =>
            updateState(sd, (cur) =>
              cur.lockedBy && cur.running
                ? { ...cur, linked: undefined, carry: undefined, prevTurn } // another session locked this folder meanwhile: keep its lock
                : { running: false, updatedAt: '', turnStartedAt: cur.turnStartedAt, prevTurn },
            ),
          );
        } catch (e) {
          shadowLog(`clearing links failed: ${(e as Error)?.message ?? String(e)}`);
        }
      }
      if (had) await maybeGc(projectDir, sd, { log: shadowLog }).catch(() => {});
      await flush();
      return;
    }

    if (!json) return await log(storageDir, event, parseError ?? 'no input');
    const tool = str(json.tool_name);
    if (isWindowed(tool)) {
      const input = (json.tool_input ?? {}) as Record<string, unknown>;
      let key = str(json.tool_use_id);
      if (event === 'PreToolUse') {
        if (!key) {
          key = `gen-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
          shadowLog(`no tool_use_id; using ${key}`);
        }
        if ((await readState(sd)).running && (await trackBash(sd))) await openWindows(projectDir, sd, key, input.run_in_background === true, ctx);
      } else if (key) {
        // PostToolUse, or PostToolUseFailure (a failed, interrupted or timed-out call): handled the same, so a failed call
        // does not leave its window open until Stop. Closed even when trackBash was switched off meanwhile: no window
        // should wait for Stop for nothing.
        const linked = (await readState(sd)).linked ?? [];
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
      await flush();
      return;
    }
    if (event !== 'PreToolUse') return;
    if (!tool || !TRACKED_TOOLS.has(tool)) return;
    const input = (json.tool_input ?? {}) as Record<string, unknown>;
    const file = str(input.file_path) ?? str(input.notebook_path);
    if (!file) return await log(storageDir, event, `${tool}: no file path`);
    const route = routeFor(projectDir, file, env);
    if (route && normalizeProjectDir(route.root) !== normalizeProjectDir(projectDir)) {
      // Edit lands in another open folder: lock that folder's review for the turn and remember to unlock it at Stop.
      const ownerDir = storageDirFor(route.root, env);
      const o0 = await readState(ownerDir);
      if (!(o0.running && o0.lockedBy !== sd)) {
        const linked = await withSnapshotLock(sd, async () => (await addLinked(sd, ownerDir), true)); // link first, so Stop always finds it
        if (linked === undefined) shadowLog('snapshot lock busy; routed edit not linked');
        else {
          const locked = await withSnapshotLock(ownerDir, async () => {
            const o = await readState(ownerDir);
            if (o.running && o.lockedBy !== sd) return; // its own live session (or another's): leave its state alone
            if (!(await readState(sd)).running) return; // late: the session already stopped
            const turnStartedAt = (await readState(sd)).turnStartedAt;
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
    await captureBaseline(projectDir, file, env, sessionId);
    await flush();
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
      await runHook(process.argv.slice(2), await readStdin(), process.env);
    } catch {
      // never break Claude
    }
    process.exit(0);
  })();
}
