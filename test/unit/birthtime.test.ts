import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { birthtimeReliable, type ProbeFs } from '../../src/hook/birthtime';

interface Stub {
  fs: ProbeFs;
  calls: string[];
  cache: { value: Record<string, boolean> | undefined };
}

/** births: values returned by successive stats of the probe file. The dir stat only gives dev. */
function stub(
  opts: {
    births?: number[];
    ctimes?: number[];
    dev?: number;
    cached?: Record<string, boolean>;
    writeErr?: boolean | string;
    statErrAt?: number;
    dirStatErr?: boolean;
    writeJsonErr?: boolean;
  } = {},
): Stub {
  const calls: string[] = [];
  const births = opts.births ?? [1_000_000, 1_000_000];
  let probeStats = 0;
  const cache = { value: opts.cached };
  const f: ProbeFs = {
    async writeFile() {
      calls.push('writeFile');
      if (opts.writeErr) {
        const code = typeof opts.writeErr === 'string' ? opts.writeErr : 'EACCES';
        throw Object.assign(new Error(code), { code });
      }
    },
    async stat(file) {
      if (path.basename(file).startsWith('.claude-review-probe')) {
        calls.push('stat');
        const i = probeStats++;
        if (opts.statErrAt === i) throw new Error('boom');
        const b = births[Math.min(i, births.length - 1)];
        const c = opts.ctimes ? opts.ctimes[Math.min(i, opts.ctimes.length - 1)] : b + 999;
        return { birthtimeMs: b, ctimeMs: c, dev: opts.dev ?? 7 };
      }
      calls.push('statDir');
      if (opts.dirStatErr) throw new Error('ENOENT');
      return { birthtimeMs: 1, ctimeMs: 1, dev: opts.dev ?? 7 };
    },
    async chmod() {
      calls.push('chmod');
    },
    async utimes() {
      calls.push('utimes');
    },
    async rm() {
      calls.push('rm');
    },
    async sleep(ms) {
      calls.push(`sleep${ms}`);
    },
    async readJson() {
      return cache.value;
    },
    async writeJson(_file, value) {
      if (opts.writeJsonErr) throw new Error('EPERM');
      cache.value = value;
      calls.push('writeJson');
    },
  };
  return { fs: f, calls, cache };
}

describe('birthtimeReliable', () => {
  it('reliable: true, cached, temp removed, sleep between create and chmod', async () => {
    const s = stub();
    expect(await birthtimeReliable('/proj', { root: '/root', fs: s.fs })).toBe(true);
    expect(s.cache.value).toEqual({ '7': true });
    expect(s.calls.filter((c) => c === 'rm')).toHaveLength(1);
    expect(s.calls.indexOf('sleep20')).toBeGreaterThan(s.calls.indexOf('writeFile'));
    expect(s.calls.indexOf('sleep20')).toBeLessThan(s.calls.indexOf('chmod'));
  });

  it('zero birth time: false, cached', async () => {
    const s = stub({ births: [0, 0] });
    expect(await birthtimeReliable('/proj', { root: '/root', fs: s.fs })).toBe(false);
    expect(s.cache.value).toEqual({ '7': false });
  });

  it('birth time changes after chmod/utimes: false', async () => {
    const s = stub({ births: [1_000_000, 1_000_500] });
    expect(await birthtimeReliable('/proj', { root: '/root', fs: s.fs })).toBe(false);
    expect(s.cache.value).toEqual({ '7': false });
  });

  it('cached answers skip the probe', async () => {
    for (const v of [false, true]) {
      const s = stub({ cached: { '7': v } });
      expect(await birthtimeReliable('/proj', { root: '/root', fs: s.fs })).toBe(v);
      expect(s.calls).not.toContain('writeFile');
    }
  });

  it('a cache entry for another device does not apply', async () => {
    const s = stub({ cached: { '9': false } });
    expect(await birthtimeReliable('/proj', { root: '/root', fs: s.fs })).toBe(true);
    expect(s.cache.value).toEqual({ '9': false, '7': true });
  });

  it('probe error: false, nothing cached, no throw', async () => {
    const s = stub({ writeErr: true });
    expect(await birthtimeReliable('/proj', { root: '/root', fs: s.fs })).toBe(false);
    expect(s.cache.value).toBeUndefined();
  });

  it('removes the temp file even when the second stat throws', async () => {
    const s = stub({ statErrAt: 1 });
    expect(await birthtimeReliable('/proj', { root: '/root', fs: s.fs })).toBe(false);
    expect(s.calls).toContain('rm');
    expect(s.cache.value).toBeUndefined();
  });

  it('birth time equal to ctime after chmod/utimes (ctime fallback): false', async () => {
    const s = stub({ births: [1_000_000, 1_000_000], ctimes: [1_000_000, 1_000_000] });
    expect(await birthtimeReliable('/proj', { root: '/root', fs: s.fs })).toBe(false);
    expect(s.cache.value).toEqual({ '7': false });
  });

  it('dev 0 or non-finite: probes every time, no cache read or write', async () => {
    for (const dev of [0, NaN]) {
      const s = stub({ dev, cached: { [String(dev)]: false } });
      expect(await birthtimeReliable('/proj', { root: '/root', fs: s.fs })).toBe(true);
      expect(s.calls).toContain('writeFile');
      expect(s.calls).not.toContain('writeJson');
      expect(s.cache.value).toEqual({ [String(dev)]: false });
    }
  });

  it('write failure other than EEXIST: rm attempted; EEXIST: rm not called', async () => {
    const a = stub({ writeErr: true });
    expect(await birthtimeReliable('/proj', { root: '/root', fs: a.fs })).toBe(false);
    expect(a.calls).toContain('rm');
    const b = stub({ writeErr: 'EEXIST' });
    expect(await birthtimeReliable('/proj', { root: '/root', fs: b.fs })).toBe(false);
    expect(b.calls).not.toContain('rm');
  });

  it('dir stat failure: false, no probe file written', async () => {
    const s = stub({ dirStatErr: true });
    expect(await birthtimeReliable('/proj', { root: '/root', fs: s.fs })).toBe(false);
    expect(s.calls).not.toContain('writeFile');
    expect(s.calls).not.toContain('rm');
  });

  it('failing writeJson still returns the computed value', async () => {
    const s = stub({ writeJsonErr: true });
    expect(await birthtimeReliable('/proj', { root: '/root', fs: s.fs })).toBe(true);
    expect(s.calls).toContain('rm');
  });

  it('chmod and utimes happen before the second stat', async () => {
    const s = stub();
    await birthtimeReliable('/proj', { root: '/root', fs: s.fs });
    const stats = s.calls.map((c, i) => (c === 'stat' ? i : -1)).filter((i) => i >= 0);
    expect(stats).toHaveLength(2);
    expect(s.calls.indexOf('chmod')).toBeLessThan(stats[1]);
    expect(s.calls.indexOf('utimes')).toBeLessThan(stats[1]);
    expect(s.calls.indexOf('chmod')).toBeGreaterThan(stats[0]);
  });

  it('real fs: corrupt cache file is ignored and replaced; non-boolean entries dropped', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-bt-'));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-btroot-'));
    try {
      fs.writeFileSync(path.join(root, 'fs-probe.json'), '{not json');
      const r1 = await birthtimeReliable(dir, { root });
      expect(typeof r1).toBe('boolean');
      const j = JSON.parse(fs.readFileSync(path.join(root, 'fs-probe.json'), 'utf8'));
      expect(Object.values(j).every((v) => typeof v === 'boolean')).toBe(true);
      fs.writeFileSync(path.join(root, 'fs-probe.json'), JSON.stringify({ junk: 'x', other: true }));
      await birthtimeReliable(dir, { root });
      const j2 = JSON.parse(fs.readFileSync(path.join(root, 'fs-probe.json'), 'utf8'));
      expect(j2.junk).toBeUndefined();
      expect(j2.other).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('real file system: boolean, no probe file left', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-bt-'));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-btroot-'));
    try {
      const r = await birthtimeReliable(dir, { root });
      expect(typeof r).toBe('boolean');
      if (process.platform === 'win32') expect(r).toBe(true);
      expect(fs.readdirSync(dir).filter((n) => n.startsWith('.claude-review-probe'))).toEqual([]);
      expect(fs.readdirSync(root).filter((n) => n.includes('.tmp'))).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
