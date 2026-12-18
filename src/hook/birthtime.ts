import fsp from 'node:fs/promises';
import path from 'node:path';
import { storageRoot } from '../shared/paths';

export interface ProbeFs {
  writeFile(file: string, data: string): Promise<void>;
  stat(file: string): Promise<{ birthtimeMs: number; ctimeMs: number; dev: number }>;
  chmod(file: string, mode: number): Promise<void>;
  utimes(file: string, atime: Date, mtime: Date): Promise<void>;
  rm(file: string): Promise<void>;
  sleep(ms: number): Promise<void>;
  readJson(file: string): Promise<Record<string, boolean> | undefined>;
  writeJson(file: string, value: Record<string, boolean>): Promise<void>;
}

const realFs: ProbeFs = {
  writeFile: (f, d) => fsp.writeFile(f, d, { flag: 'wx' }),
  stat: async (f) => {
    const s = await fsp.stat(f);
    return { birthtimeMs: s.birthtimeMs, ctimeMs: s.ctimeMs, dev: s.dev };
  },
  chmod: (f, m) => fsp.chmod(f, m),
  utimes: (f, a, m) => fsp.utimes(f, a, m),
  rm: (f) => fsp.rm(f, { force: true }),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  readJson: async (f) => {
    try {
      const j = JSON.parse(await fsp.readFile(f, 'utf8'));
      if (!j || typeof j !== 'object' || Array.isArray(j)) return undefined;
      const out: Record<string, boolean> = {};
      for (const [k, v] of Object.entries(j)) if (typeof v === 'boolean') out[k] = v;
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

/**
 * Whether the file system holding dir keeps a stable creation time (it must not follow chmod or
 * utimes). Probed once per device with a tiny temp file in dir; the answer is cached in
 * <root>/fs-probe.json as { "<dev>": boolean }. Never throws: any error means false (unreliable,
 * so a change is missed rather than a file deleted) and is not cached.
 */
export async function birthtimeReliable(dir: string, opts: { root?: string; fs?: ProbeFs } = {}): Promise<boolean> {
  const f = opts.fs ?? realFs;
  const cacheFile = path.join(opts.root ?? storageRoot(), 'fs-probe.json');
  const probe = path.join(dir, `.claude-review-probe-${process.pid}-${Math.random().toString(36).slice(2, 10)}`);
  let created = false;
  try {
    const st = await f.stat(dir);
    // dev 0 (some network shares, FUSE) may be shared by unrelated volumes: probe every time, no cache.
    const useCache = Number.isFinite(st.dev) && st.dev !== 0;
    const dev = String(st.dev);
    const cache = useCache ? ((await f.readJson(cacheFile)) ?? {}) : {};
    if (useCache && typeof cache[dev] === 'boolean') return cache[dev];

    try {
      await f.writeFile(probe, 'x');
      created = true;
    } catch (e) {
      // EEXIST: not our file, never remove it. Other errors may have left a partial file.
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') created = true;
      throw e;
    }
    const first = await f.stat(probe);
    await f.sleep(20);
    await f.chmod(probe, 0o600);
    const now = new Date();
    await f.utimes(probe, now, now);
    const second = await f.stat(probe);
    // Where the birth time is really the ctime (no statx), it moves with chmod and equals ctime.
    const ok = first.birthtimeMs > 0 && second.birthtimeMs === first.birthtimeMs && second.birthtimeMs !== second.ctimeMs;
    if (useCache) {
      try {
        await f.writeJson(cacheFile, { ...((await f.readJson(cacheFile)) ?? cache), [dev]: ok });
      } catch {
        // a lost cache write only costs one more probe
      }
    }
    return ok;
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
