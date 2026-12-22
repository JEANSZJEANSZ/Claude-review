import { constants } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { normalizeProjectDir, storageRoot } from '../shared/paths';

/**
 * fs-probe.json: `"v2:<dev>": boolean` per device, and `denied`: folders where the probe was refused or could not tell,
 * with the time of the try (epoch ms). 0.6.0 ignores `denied` and drops it when it rewrites the file: that costs one
 * more try. A key without `v2:` is an answer of 0.6.0, whose probe could be wrong both ways: kept for it, never read.
 */
export type ProbeCache = Record<string, boolean | Record<string, number>>;

export interface ProbeFs {
  writeFile(file: string, data: string): Promise<void>;
  append(file: string, data: string): Promise<void>;
  stat(file: string): Promise<{ birthtimeMs: number; ctimeMs: number; dev: number }>;
  chmod(file: string, mode: number): Promise<void>;
  utimes(file: string, atime: Date, mtime: Date): Promise<void>;
  rm(file: string): Promise<void>;
  /** Names in a folder. */
  list(dir: string): Promise<string[]>;
  /** Like stat, but of a link itself. */
  lstat(file: string): Promise<{ isFile: boolean; birthtimeMs: number; mtimeMs: number; ctimeMs: number }>;
  sleep(ms: number): Promise<void>;
  readJson(file: string): Promise<ProbeCache | undefined>;
  writeJson(file: string, value: ProbeCache): Promise<void>;
}

const realFs: ProbeFs = {
  writeFile: (f, d) => fsp.writeFile(f, d, { flag: 'wx' }),
  append: (f, d) => fsp.appendFile(f, d, { flag: constants.O_WRONLY | constants.O_APPEND }), // never makes the file again
  stat: async (f) => {
    const s = await fsp.stat(f);
    return { birthtimeMs: s.birthtimeMs, ctimeMs: s.ctimeMs, dev: s.dev };
  },
  chmod: (f, m) => fsp.chmod(f, m),
  utimes: (f, a, m) => fsp.utimes(f, a, m),
  rm: (f) => fsp.rm(f, { force: true }),
  list: (d) => fsp.readdir(d),
  lstat: async (f) => {
    const s = await fsp.lstat(f);
    return { isFile: s.isFile(), birthtimeMs: s.birthtimeMs, mtimeMs: s.mtimeMs, ctimeMs: s.ctimeMs };
  },
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  readJson: async (f) => {
    try {
      const j = JSON.parse(await fsp.readFile(f, 'utf8'));
      if (!j || typeof j !== 'object' || Array.isArray(j)) return undefined;
      const out: ProbeCache = {};
      for (const [k, v] of Object.entries(j)) if (typeof v === 'boolean') out[k] = v;
      if (j.denied && typeof j.denied === 'object') {
        out.denied = Object.fromEntries(Object.entries(j.denied).filter((e): e is [string, number] => typeof e[1] === 'number'));
      }
      return out;
    } catch {
      return undefined;
    }
  },
  writeJson: async (f, v) => {
    await fsp.mkdir(path.dirname(f), { recursive: true });
    const tmp = `${f}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(v));
    try {
      await fsp.rename(tmp, f);
    } catch (e) {
      await fsp.rm(tmp, { force: true });
      throw e;
    }
  },
};

/** The largest time step of a file system in use (FAT modified times: 2 s), with a margin. */
const COARSE_WAIT_MS = 2100;
/** How far back the probe sets the modified time: far more than any time step. */
const PAST_MS = 24 * 60 * 60_000;
/** A folder where the probe was refused, or could not tell, is not tried again for this long. */
const DENIED_TTL_MS = 60 * 60_000;
const DENIED_CODES = new Set(['EACCES', 'EPERM', 'EROFS']);
/** A creation time this far ahead of our clock means the drive's clock is ahead; less is measuring noise. */
const CLOCK_AHEAD_MS = 100;
/** The full name of a probe file, as birthtimeReliable makes it. */
const PROBE_NAME = /^\.claude-review-probe-\d+-[a-z0-9]{1,8}$/;
/** A probe takes a few seconds at most: an older file was left by a killed hook. */
const LEFTOVER_MS = 60_000;

/**
 * Removes the probe files that killed hooks left in `dir`. True when one is too new to remove (a running hook may own
 * it). Its age counts from the latest of its times: the probe sets the modified time a day back, and on macOS the
 * creation time goes with it. Never throws.
 */
async function sweepLeftovers(f: ProbeFs, dir: string, now: number): Promise<boolean> {
  let young = false;
  try {
    for (const name of await f.list(dir)) {
      if (!PROBE_NAME.test(name)) continue;
      const file = path.join(dir, name);
      try {
        const st = await f.lstat(file);
        if (!st.isFile) continue;
        const age = now - Math.max(st.birthtimeMs, st.mtimeMs, st.ctimeMs);
        if (age > LEFTOVER_MS) await f.rm(file);
        else if (age >= 0) young = true;
      } catch {
        // gone or in use: the next probe tries again
      }
    }
  } catch {
    // unreadable folder: nothing to remove
  }
  return young;
}

/**
 * Whether the creation time of `probe` (a file made just now) stays when the file changes. The harm to rule out is a
 * creation time that moves LATER: an old file that was only modified would then look new. A move to an earlier time is
 * harmless. What the systems do:
 * - NTFS, exFAT, ext4 and btrfs with statx: it never moves.
 * - macOS (APFS, HFS+): utimes to an earlier time pulls it back with it, and nothing moves it later again.
 * - No real creation time: it is a copy of the change time (which utimes cannot set, only bump to now), of the modified
 *   time, of the oldest of all times, or of the last content write.
 * So the modified time goes a day back and then forward again, and the content changes: copies of settable times move
 * later here, whatever the time step. Copies of a clock time move later only once that clock has ticked: 20 ms is
 * enough for a fine clock, but a creation time on a round tenth of a second, or still equal to the change time, may mean
 * steps of up to 2 s. Then wait one step and change the file again. macOS needs no wait: its creation time is a day
 * back by then.
 *
 * Undefined: the drive's clock is ahead of ours (a network share). Creation times there are compared with our clock, so
 * a file made shortly before a shell call would look newer than its start. Clocks get corrected: not an answer for good.
 */
async function birthStays(f: ProbeFs, probe: string, mayWait: boolean, now: () => number): Promise<boolean | undefined> {
  const first = await f.stat(probe);
  const born = first.birthtimeMs;
  if (!(born > 0)) return false;
  if (born > now() + CLOCK_AHEAD_MS) return undefined;
  await f.sleep(20);
  await f.chmod(probe, 0o600);
  const past = new Date(born - PAST_MS);
  await f.utimes(probe, past, past);
  const back = await f.stat(probe);
  const again = new Date(born);
  await f.utimes(probe, again, again);
  await f.append(probe, 'x');
  let last = await f.stat(probe);
  if (back.birthtimeMs > born || last.birthtimeMs > back.birthtimeMs) return false;
  const pulledBack = last.birthtimeMs < born - PAST_MS / 2;
  if (!pulledBack && (born % 100 === 0 || last.birthtimeMs === last.ctimeMs)) {
    if (!mayWait) return false;
    await f.sleep(COARSE_WAIT_MS);
    await f.append(probe, 'x');
    const later = await f.stat(probe);
    if (later.birthtimeMs > last.birthtimeMs) return false;
    last = later;
  }
  return last.birthtimeMs > 0 && last.birthtimeMs !== last.ctimeMs;
}

function deniedIn(cache: ProbeCache): Record<string, number> {
  return typeof cache.denied === 'object' ? cache.denied : {};
}

/** Whether a try at `at` still counts at `now`. A time in the future (the clock was set back) does not. */
function deniedCounts(at: number | undefined, now: number): boolean {
  return at !== undefined && at <= now && now - at < DENIED_TTL_MS;
}

/**
 * Whether the file system holding dir keeps a stable creation time (see birthStays). Probed once per device with a tiny
 * temp file in dir: about 20 ms, or 2 s where times are stored in coarse steps. The answer is cached in
 * <root>/fs-probe.json (see ProbeCache). Never throws: any error means false (unreliable, so a change is missed rather
 * than a file deleted) and is not cached, except that a folder where the probe is refused, or where the clock is ahead,
 * is left alone for an hour. A probe also removes the files that killed hooks left in dir.
 */
export async function birthtimeReliable(dir: string, opts: { root?: string; fs?: ProbeFs; now?: () => number } = {}): Promise<boolean> {
  const f = opts.fs ?? realFs;
  const now = opts.now ?? Date.now;
  const cacheFile = path.join(opts.root ?? storageRoot(), 'fs-probe.json');
  const probe = path.join(dir, `.claude-review-probe-${process.pid}-${Math.random().toString(36).slice(2, 10)}`);
  let created = false;
  try {
    const st = await f.stat(dir);
    // dev 0 (some network shares, FUSE) may be shared by unrelated volumes: probe every time, no cache.
    const useCache = Number.isFinite(st.dev) && st.dev !== 0;
    const dev = `v2:${st.dev}`;
    const cache = (await f.readJson(cacheFile)) ?? {};
    const known = cache[dev];
    if (useCache && typeof known === 'boolean') return known;
    const dirKey = normalizeProjectDir(dir);
    if (deniedCounts(deniedIn(cache)[dirKey], now())) return false;

    /** Changes the cache as it is now: another hook may have written it since. */
    const save = async (change: (c: ProbeCache) => ProbeCache): Promise<void> => {
      try {
        await f.writeJson(cacheFile, change((await f.readJson(cacheFile)) ?? cache));
      } catch {
        // a lost cache write only costs one more probe
      }
    };

    const deny = (): Promise<void> => {
      const t = now();
      return save((c) => ({
        ...c,
        denied: { ...Object.fromEntries(Object.entries(deniedIn(c)).filter(([, at]) => deniedCounts(at, t))), [dirKey]: t },
      }));
    };

    // With a saved answer no probe runs again, so a leftover that is still too new would stay for good: do not save yet.
    const young = await sweepLeftovers(f, dir, now());
    try {
      await f.writeFile(probe, 'x');
      created = true;
      // Without a cache the 2 s wait would come back on every call: unsure there means unreliable.
      const ok = await birthStays(f, probe, useCache, now);
      if (ok === undefined) await deny();
      else if (useCache && !young) await save((c) => ({ ...c, [dev]: ok }));
      return ok === true;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      // EEXIST: not our file, never remove it. Other errors may have left a partial file.
      if (code !== 'EEXIST') created = true;
      if (code !== undefined && DENIED_CODES.has(code)) await deny();
      throw e;
    }
  } catch {
    return false;
  } finally {
    if (created) {
      try {
        await f.rm(probe);
      } catch {
        // best effort
      }
    }
  }
}
