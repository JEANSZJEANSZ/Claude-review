// Re-point hook entries of known projects that are not open in the editor (after an extension update the old
// extension folder is gone, and the entries would record nothing). Pure Node: no vscode API.
import { randomBytes } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import * as path from 'node:path';
import { retryTransient } from '../shared/retry';
import { hookPathOf, knownProjects, ownCommandFilter } from './removeAll';
import { allCommands, hooksUpToDate, isEnabled, mergeHooks, parseSettings } from './settings';
import { normPath, serialize, settingsFilePath } from './settingsFile';

export interface RefreshKnownOptions {
  /** This extension's folder (its parent is this editor's extensions folder). */
  extensionDir: string;
  hookJs: string;
  /** The installed Claude Code knows the turn-end events (`turnEndSupported`). */
  turnEnd?: boolean;
  root?: string;
  /** Explicit list (tests); default: knownProjects(root). */
  projects?: string[];
  /** True for a project the caller handles itself (open in this window). */
  skip?: (projectDir: string) => boolean;
  /** Time budget for the whole run, counted from the call. */
  deadlineMs: number;
  /** Longest wait on one project (a slow network path); the run goes on without it. */
  perProjectMs: number;
  log?: (message: string) => void;
  /** Test seam: runs after the first read, before the re-read that precedes the write. */
  beforeWrite?: (projectDir: string) => void | Promise<void>;
  /** Test seam: runs after the temp file is written, before the final re-read and the rename. */
  beforeRename?: (projectDir: string) => void | Promise<void>;
}

export interface RefreshKnownResult {
  rewritten: string[];
  failed: { projectDir: string; reason: string }[];
  /** Projects not visited because the total limit ran out (a count; they are also in `retry`). */
  timedOut: number;
  /** Projects worth one more try: they timed out, or were not reached in time. Other failures are in `failed` only. */
  retry: string[];
}

class TimeoutError extends Error {}

async function readIfExists(file: string): Promise<string | undefined> {
  try {
    return await fsp.readFile(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
}

async function exists(p: string): Promise<boolean> {
  try {
    await fsp.access(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * The new settings text for `text`, or undefined when nothing should be written. Rewrites only when hooks of ours are
 * enabled, no entry of ours is a working entry of another editor, and either an entry of this editor is out of date
 * or an entry's hook.js no longer exists. Malformed files throw (the caller leaves them alone).
 */
async function decide(text: string | undefined, o: RefreshKnownOptions, own: (c: string) => boolean): Promise<object | undefined> {
  if (text === undefined) return undefined;
  const settings = parseSettings(text);
  if (!isEnabled(settings)) return undefined;
  const cmds = allCommands(settings);
  let dead = false;
  let foreignAlive = false;
  for (const c of cmds) {
    const hp = hookPathOf(c);
    const alive = hp !== undefined && (await exists(hp));
    if (!alive) dead = true;
    else if (!own(c)) foreignAlive = true;
  }
  if (foreignAlive) return undefined; // mergeHooks would replace that working entry
  const ownStale = cmds.some(own) && !hooksUpToDate(settings, normPath(o.extensionDir), normPath, { turnEnd: o.turnEnd });
  return ownStale || dead ? mergeHooks(settings, o.hookJs, { turnEnd: o.turnEnd }) : undefined;
}

/** Set when the time limit passed: work that is still running must not write any more. */
interface Cancel {
  cancelled: boolean;
}

function withTimeout<T>(work: (c: Cancel) => Promise<T>, ms: number, what: string): Promise<T> {
  const c: Cancel = { cancelled: false };
  let timer: NodeJS.Timeout;
  const t = new Promise<never>((_, rej) => {
    timer = setTimeout(() => {
      c.cancelled = true;
      rej(new TimeoutError(`${what} timed out after ${ms} ms`));
    }, ms);
  });
  return Promise.race([work(c), t]).finally(() => clearTimeout(timer));
}

/**
 * Write `text` over `file` through a uniquely named temp file in the same folder and a rename (retrying a brief
 * Windows lock), so a reader never sees half a file. A symlinked file is written at its real target, so the link
 * survives. Gives up (false, file untouched) when the file is no longer `expected` just before the rename, or when
 * cancelled; the temp file is always removed on failure.
 */
async function writeAtomic(file: string, text: string, expected: string, c: Cancel, o: RefreshKnownOptions, projectDir: string): Promise<boolean> {
  const real = await fsp.realpath(file);
  const tmp = path.join(path.dirname(real), `${path.basename(real)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  try {
    if (c.cancelled) return false;
    await fsp.writeFile(tmp, text, 'utf8');
    await o.beforeRename?.(projectDir);
    if (c.cancelled || (await readIfExists(real)) !== expected) {
      await fsp.rm(tmp, { force: true });
      return false;
    }
    await retryTransient(() => fsp.rename(tmp, real));
    return true;
  } catch (e) {
    await fsp.rm(tmp, { force: true }).catch(() => undefined);
    throw e;
  }
}

export async function refreshKnownProjects(o: RefreshKnownOptions): Promise<RefreshKnownResult> {
  const log = o.log ?? (() => undefined);
  const until = Date.now() + o.deadlineMs;
  const result: RefreshKnownResult = { rewritten: [], failed: [], timedOut: 0, retry: [] };
  const own = ownCommandFilter(o.extensionDir);
  const projects = (o.projects ?? knownProjects(o.root)).filter((p) => !o.skip?.(p));
  for (let i = 0; i < projects.length; i++) {
    const dir = projects[i];
    if (Date.now() >= until) {
      result.timedOut = projects.length - i;
      result.retry.push(...projects.slice(i));
      log(`refresh of other projects: time budget reached, ${result.timedOut} not reached yet`);
      break;
    }
    const file = settingsFilePath(dir);
    try {
      const done = await withTimeout(
        async (c) => {
          if (!(await exists(dir))) return false;
          const first = await readIfExists(file);
          const next = await decide(first, o, own);
          if (!next) return false;
          await o.beforeWrite?.(dir);
          // Another window may have fixed or changed the file since: decide again on what is there now.
          const again = await readIfExists(file);
          const final = again === first ? next : await decide(again, o, own);
          if (!final || again === undefined || c.cancelled) return false;
          return await writeAtomic(file, serialize(final), again, c, o, dir);
        },
        o.perProjectMs,
        dir,
      );
      if (done) {
        result.rewritten.push(dir);
        log(`refreshed stale hook path in ${file}`);
      }
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      if (e instanceof TimeoutError) {
        result.retry.push(dir); // slow, not broken: the editor may only have been busy
        log(`refresh of ${dir}: ${reason}`);
        continue;
      }
      result.failed.push({ projectDir: dir, reason });
      log(`refresh failed for ${dir}: ${reason}`);
    }
  }
  return result;
}

export interface RefreshWithRetryOptions extends RefreshKnownOptions {
  /** Wait before the single retry (about a minute). */
  retryDelayMs: number;
}

/**
 * Run the refresh, then try once more, after `retryDelayMs`, only the projects that timed out or were not reached.
 * Projects the caller has opened since (`skip`) are left out of the retry. `dispose` cancels a waiting retry.
 * `done` resolves when everything is finished or cancelled.
 */
export function refreshWithRetry(o: RefreshWithRetryOptions): { done: Promise<void>; dispose(): void } {
  const log = o.log ?? (() => undefined);
  let timer: NodeJS.Timeout | undefined;
  let disposed = false;
  let wake: (() => void) | undefined;
  const done = (async () => {
    const first = await refreshKnownProjects(o);
    if (first.retry.length === 0 || disposed) return;
    log(`refresh of other projects: ${first.retry.length} project(s) timed out or were not reached; will try again in a minute`);
    await new Promise<void>((resolve) => {
      wake = resolve;
      timer = setTimeout(resolve, o.retryDelayMs);
    });
    if (disposed) return;
    const second = await refreshKnownProjects({ ...o, projects: first.retry });
    log(`refresh of other projects, second try: ${second.rewritten.length} rewritten, ${second.retry.length} still too slow, ${second.failed.length} failed`);
    for (const dir of second.retry) log(`${dir} could not be refreshed in time; opening the project in the editor repairs it`);
  })();
  return {
    done,
    dispose: () => {
      disposed = true;
      if (timer) clearTimeout(timer);
      wake?.();
    },
  };
}
