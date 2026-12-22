import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { birthtimeReliable, type ProbeCache, type ProbeFs } from '../../src/hook/birthtime';

interface Stub {
  fs: ProbeFs;
  calls: string[];
  cache: { value: ProbeCache | undefined };
}

/** births: values returned by successive stats of the probe file. The dir stat only gives dev. */
function stub(
  opts: {
    births?: number[];
    ctimes?: number[];
    dev?: number;
    cached?: ProbeCache;
    writeErr?: boolean | string;
    /** Error code of chmod / utimes / append. */
    stepErr?: { step: 'chmod' | 'utimes' | 'append'; code: string };
    statErrAt?: number;
    dirStatErr?: boolean;
    writeJsonErr?: boolean;
  } = {},
): Stub {
  const calls: string[] = [];
  const step = (name: 'chmod' | 'utimes' | 'append') => {
    calls.push(name);
    if (opts.stepErr?.step === name) throw Object.assign(new Error(opts.stepErr.code), { code: opts.stepErr.code });
  };
  const births = opts.births ?? [1_000_003, 1_000_003]; // not a whole second: a fine clock
  let probeStats = 0;
  const cache: { value: ProbeCache | undefined } = { value: opts.cached };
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
    async append() {
      step('append');
    },
    async chmod() {
      step('chmod');
    },
    async utimes() {
      step('utimes');
    },
    list: async () => [],
    lstat: async () => ({ isFile: true, birthtimeMs: 1, mtimeMs: 1, ctimeMs: 1 }),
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
    expect(s.cache.value).toEqual({ 'v2:7': true });
    expect(s.calls.filter((c) => c === 'rm')).toHaveLength(1);
    expect(s.calls.indexOf('sleep20')).toBeGreaterThan(s.calls.indexOf('writeFile'));
    expect(s.calls.indexOf('sleep20')).toBeLessThan(s.calls.indexOf('chmod'));
  });

  it('zero birth time: false, cached', async () => {
    const s = stub({ births: [0, 0] });
    expect(await birthtimeReliable('/proj', { root: '/root', fs: s.fs })).toBe(false);
    expect(s.cache.value).toEqual({ 'v2:7': false });
  });

  it('birth time changes after chmod/utimes: false', async () => {
    const s = stub({ births: [1_000_000, 1_000_500] });
    expect(await birthtimeReliable('/proj', { root: '/root', fs: s.fs })).toBe(false);
    expect(s.cache.value).toEqual({ 'v2:7': false });
  });

  it('cached answers skip the probe', async () => {
    for (const v of [false, true]) {
      const s = stub({ cached: { 'v2:7': v } });
      expect(await birthtimeReliable('/proj', { root: '/root', fs: s.fs })).toBe(v);
      expect(s.calls).not.toContain('writeFile');
    }
  });

  it('a cache entry for another device does not apply', async () => {
    const s = stub({ cached: { 'v2:9': false } });
    expect(await birthtimeReliable('/proj', { root: '/root', fs: s.fs })).toBe(true);
    expect(s.cache.value).toEqual({ 'v2:9': false, 'v2:7': true });
  });

  it("an answer of 0.6.0 (key without v2) is not used, and stays in the file for 0.6.0", async () => {
    const wasTrue = stub({ cached: { '7': true }, births: [1_000_003, 1_000_503] });
    expect(await birthtimeReliable('/proj', { root: '/root', fs: wasTrue.fs })).toBe(false);
    expect(wasTrue.cache.value).toEqual({ '7': true, 'v2:7': false });
    const wasFalse = stub({ cached: { '7': false } });
    expect(await birthtimeReliable('/proj', { root: '/root', fs: wasFalse.fs })).toBe(true);
    expect(wasFalse.cache.value).toEqual({ '7': false, 'v2:7': true });
  });

  it('probe error: false, no answer cached for the device, no throw', async () => {
    const s = stub({ writeErr: true });
    expect(await birthtimeReliable('/proj', { root: '/root', fs: s.fs })).toBe(false);
    expect(s.cache.value?.['v2:7']).toBeUndefined();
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
    expect(s.cache.value).toEqual({ 'v2:7': false });
  });

  it('dev 0 or non-finite: probes every time, no cache read or write', async () => {
    for (const dev of [0, NaN]) {
      const s = stub({ dev, cached: { [`v2:${dev}`]: false } });
      expect(await birthtimeReliable('/proj', { root: '/root', fs: s.fs })).toBe(true);
      expect(s.calls).toContain('writeFile');
      expect(s.calls).not.toContain('writeJson');
      expect(s.cache.value).toEqual({ [`v2:${dev}`]: false });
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

  it('chmod and utimes happen before the second stat, a content change before the third', async () => {
    const s = stub();
    await birthtimeReliable('/proj', { root: '/root', fs: s.fs });
    const stats = s.calls.map((c, i) => (c === 'stat' ? i : -1)).filter((i) => i >= 0);
    expect(stats).toHaveLength(3);
    expect(s.calls.indexOf('append')).toBeGreaterThan(stats[1]);
    expect(s.calls.indexOf('append')).toBeLessThan(stats[2]);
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

/** What a modelled file system reports as the creation time. */
type BirthKind =
  | 'real' // stored once: NTFS, exFAT, ext4 and btrfs with statx
  | 'mac' // stored, but utimes to an earlier time pulls it back: APFS, HFS+
  | 'ctime' // the change time: Linux without statx
  | 'ctimeCopy' // the change time, stored in coarser steps (`copyStep`)
  | 'mtime' // the modified time: some FUSE and WinFsp drives
  | 'oldest' // the oldest of the three times: some network shares
  | 'content' // the time of the last content write; utimes and chmod do not move it
  | 'none'; // 0: not supported

interface Model {
  fs: ProbeFs;
  /** Total time slept. */
  slept: () => number;
  /** The clock of the file system. */
  now: () => number;
}

/** A file system with its own clock, holding times in steps of `step` ms (rounded down). `phase`: ms since the last 2 s tick at the start. */
function model(birth: BirthKind, step: number, opts: { phase?: number; dev?: number; copyStep?: number } = {}): Model {
  let clock = 1_766_000_000_000 + (opts.phase ?? 0);
  let slept = 0;
  let file: { born: number; a: number; m: number; c: number; w: number } | undefined;
  const floor = (t: number, s = step) => Math.floor(t / s) * s;
  /** Every operation takes a little time. */
  const tick = () => floor((clock += 0.3));
  const birthOf = (x: NonNullable<typeof file>) =>
    ({ real: x.born, mac: x.born, ctime: x.c, ctimeCopy: floor(x.c, opts.copyStep ?? 2000), mtime: x.m, oldest: Math.min(x.a, x.m, x.c), content: x.w, none: 0 })[birth];
  let cache: ProbeCache | undefined;
  return {
    slept: () => slept,
    now: () => clock,
    fs: {
      list: async () => [],
      lstat: async () => ({ isFile: true, birthtimeMs: 1, mtimeMs: 1, ctimeMs: 1 }),
      async writeFile() {
        const t = tick();
        file = { born: t, a: t, m: t, c: t, w: t };
      },
      async append() {
        const t = tick();
        file = { ...file!, m: t, c: t, w: t };
      },
      async stat(f) {
        if (!path.basename(f).startsWith('.claude-review-probe')) return { birthtimeMs: 1, ctimeMs: 1, dev: opts.dev ?? 7 };
        return { birthtimeMs: birthOf(file!), ctimeMs: file!.c, dev: opts.dev ?? 7 };
      },
      async chmod() {
        file = { ...file!, c: tick() };
      },
      async utimes(_f, a, m) {
        const mt = floor(m.getTime());
        file = { ...file!, a: floor(a.getTime()), m: mt, c: tick() };
        if (birth === 'mac' && mt < file.born) file.born = mt;
      },
      async rm() {
        file = undefined;
      },
      async sleep(ms) {
        slept += ms;
        clock += ms;
      },
      readJson: async () => cache,
      writeJson: async (_f, v) => void (cache = v),
    },
  };
}

/** Every distance from the last tick, including those where the tick falls between two steps of the probe. */
const PHASES = [...Array.from({ length: 100 }, (_, i) => i * 20 + 1), ...Array.from({ length: 60 }, (_, i) => 1970 + i * 0.5)];

describe('birthtimeReliable on modelled file systems', () => {
  const answers = async (birth: BirthKind, step: number, copyStep?: number) => {
    const out = new Set<boolean>();
    let longest = 0;
    for (const phase of PHASES) {
      const m = model(birth, step, { phase, copyStep });
      out.add(await birthtimeReliable('/proj', { root: '/root', fs: m.fs, now: m.now }));
      longest = Math.max(longest, m.slept());
    }
    return { answers: [...out], longest };
  };

  it('Windows, Linux with statx (fine clock, real creation time): reliable, without a long wait', async () => {
    // 0.1 ms steps: like NTFS and ext4, a creation time on a whole second is a rare accident.
    const r = await answers('real', 0.1);
    expect(r.answers).toEqual([true]);
    expect(r.longest).toBe(20);
  });

  it('a creation time in 1 ms steps is reliable', async () => {
    expect((await answers('real', 1)).answers).toEqual([true]);
  });

  it('a real creation time in 50 ms steps (still equal to the change time after 20 ms) is reliable', async () => {
    expect((await answers('real', 50)).answers).toEqual([true]);
  });

  it('a file system with 2 s timestamps and a real creation time is reliable', async () => {
    const r = await answers('real', 2000);
    expect(r.answers).toEqual([true]);
    expect(r.longest).toBeLessThanOrEqual(2200);
  });

  it('a file system with 1 s timestamps and a real creation time is reliable', async () => {
    expect((await answers('real', 1000)).answers).toEqual([true]);
  });

  it('macOS (utimes pulls the creation time back): reliable without a long wait, with 1 ms, 1 s and 2 s steps', async () => {
    for (const step of [1, 1000, 2000]) {
      const r = await answers('mac', step);
      expect(r.answers, `step ${step}`).toEqual([true]);
      expect(r.longest, `step ${step}`).toBe(20);
    }
  });

  it('a file system where creation time follows ctime is unreliable, with 1 ms and with 2 s steps', async () => {
    for (const step of [1, 1000, 2000]) expect((await answers('ctime', step)).answers, `step ${step}`).toEqual([false]);
  });

  it('a creation time that is a coarse copy of a finer ctime is unreliable', async () => {
    for (const copyStep of [100, 500, 1000, 2000]) expect((await answers('ctimeCopy', 0.1, copyStep)).answers, `step ${copyStep}`).toEqual([false]);
  });

  it('a file system where creation time follows mtime is unreliable, with 1 ms and with 2 s steps', async () => {
    for (const step of [1, 1000, 2000]) expect((await answers('mtime', step)).answers, `step ${step}`).toEqual([false]);
  });

  it('a creation time made up from the oldest of the other times is unreliable, with 1 ms and with 2 s steps', async () => {
    for (const step of [1, 1000, 2000]) expect((await answers('oldest', step)).answers, `step ${step}`).toEqual([false]);
  });

  it('a creation time that restarts at each content write is unreliable, with 1 ms and with 2 s steps', async () => {
    for (const step of [1, 1000, 2000]) expect((await answers('content', step)).answers, `step ${step}`).toEqual([false]);
  });

  it('no creation time at all: unreliable at once', async () => {
    const r = await answers('none', 2000);
    expect(r.answers).toEqual([false]);
    expect(r.longest).toBe(0);
  });

  it('dev 0 (never remembered) does not wait on every call: a coarse clock there is unreliable', async () => {
    const m = model('real', 2000, { dev: 0 });
    expect(await birthtimeReliable('/proj', { root: '/root', fs: m.fs })).toBe(false);
    expect(m.slept()).toBe(20);
  });

  it('the wait for a coarse clock happens once per device', async () => {
    const m = model('real', 2000);
    expect(await birthtimeReliable('/proj', { root: '/root', fs: m.fs })).toBe(true);
    const once = m.slept();
    expect(await birthtimeReliable('/proj/other', { root: '/root', fs: m.fs })).toBe(true);
    expect(m.slept()).toBe(once);
  });
});

describe('birthtimeReliable with a clock that differs from this PC (network shares)', () => {
  /** `ahead`: how far the clock of the share is ahead of this PC. */
  const on = (m: Model, ahead: number) => birthtimeReliable('/proj', { root: '/root', fs: m.fs, now: () => m.now() - ahead });

  it('ahead: unreliable, an old file there can look newer than the start of a shell call', async () => {
    for (const ahead of [150, 5000, 5 * 60_000]) for (const step of [0.1, 1]) expect(await on(model('real', step), ahead), `${ahead} ms`).toBe(false);
  });

  it('ahead on macOS too, where the creation time is a day back at the end of the probe', async () => {
    expect(await on(model('mac', 0.1), 5000)).toBe(false);
  });

  it('a few ms ahead, or any time behind: reliable', async () => {
    for (const ahead of [50, 0, -5000, -5 * 60_000]) expect(await on(model('real', 0.1), ahead), `${ahead} ms`).toBe(true);
  });

  it('is asked again after an hour, because clocks get corrected', async () => {
    const m = model('real', 0.1);
    expect(await on(m, 5000)).toBe(false);
    const once = m.slept();
    expect(await on(m, 0)).toBe(false); // corrected at once: the refusal still counts
    expect(m.slept()).toBe(once);
    await m.fs.sleep(61 * 60_000);
    expect(await on(m, 0)).toBe(true);
  });
});

describe('birthtimeReliable removes the probe files of killed hooks', () => {
  const NAME = '.claude-review-probe-4242-abcd1234';
  const MIN = 60_000;
  const withDirs = async (run: (dir: string, root: string) => Promise<void>) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-bt-'));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-btroot-'));
    try {
      await run(dir, root);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(root, { recursive: true, force: true });
    }
  };
  const probeAt = (dir: string, root: string, later: number) => birthtimeReliable(dir, { root, now: () => Date.now() + later });
  /** A file as a kill leaves it: made just now, with the modified time a day back. */
  const leave = (file: string) => {
    fs.writeFileSync(file, 'x');
    const past = new Date(Date.now() - 24 * 60 * MIN);
    fs.utimesSync(file, past, past);
  };

  it('real fs: one older than a minute goes, everything else stays', async () => {
    await withDirs(async (dir, root) => {
      leave(path.join(dir, NAME));
      const others = ['.claude-review-probe-4242-ABCD', '.claude-review-probe-4242-abcdefghi', '.claude-review-probe-x-abc', '.claude-review-probe.txt', 'x.claude-review-probe-1-a', '.claude-review-probe-1-a.txt'];
      for (const n of others) leave(path.join(dir, n));
      fs.mkdirSync(path.join(dir, '.claude-review-probe-7-dir'));
      fs.mkdirSync(path.join(dir, 'sub'));
      leave(path.join(dir, 'sub', NAME));
      fs.symlinkSync(path.join(dir, 'sub'), path.join(dir, '.claude-review-probe-8-link'), 'junction');
      await probeAt(dir, root, 2 * MIN);
      expect(fs.readdirSync(dir).sort()).toEqual([...others, '.claude-review-probe-7-dir', '.claude-review-probe-8-link', 'sub'].sort());
      expect(fs.readdirSync(path.join(dir, 'sub'))).toEqual([NAME]);
    });
  });

  it('real fs: a newer one may belong to a running hook and stays; the answer is not saved, so a later call removes it', async () => {
    await withDirs(async (dir, root) => {
      leave(path.join(dir, NAME));
      const first = await probeAt(dir, root, 20_000);
      expect(fs.readdirSync(dir)).toEqual([NAME]);
      expect(fs.existsSync(path.join(root, 'fs-probe.json'))).toBe(false);
      expect(await probeAt(dir, root, 2 * MIN)).toBe(first);
      expect(fs.readdirSync(dir)).toEqual([]);
      expect(Object.values(JSON.parse(fs.readFileSync(path.join(root, 'fs-probe.json'), 'utf8')))).toEqual([first]);
    });
  });

  it('does not look at the folder when the answer is known', async () => {
    const s = stub({ cached: { 'v2:7': true } });
    let listed = 0;
    s.fs.list = async () => (listed++, [NAME]);
    await birthtimeReliable('/proj', { root: '/root', fs: s.fs });
    expect(listed).toBe(0);
  });

  it('a running probe on macOS (creation and modified time a day back, changed just now) is left alone', async () => {
    const t = 1_766_000_000_000;
    const s = stub();
    const removed: string[] = [];
    s.fs.list = async () => [NAME];
    s.fs.lstat = async () => ({ isFile: true, birthtimeMs: t - 24 * 60 * MIN, mtimeMs: t - 24 * 60 * MIN, ctimeMs: t - 5 });
    s.fs.rm = async (f) => void removed.push(path.basename(f));
    expect(await birthtimeReliable('/proj', { root: '/root', fs: s.fs, now: () => t })).toBe(true);
    expect(removed).not.toContain(NAME);
  });

  it('a link or folder with such a name is never removed', async () => {
    const s = stub();
    const removed: string[] = [];
    s.fs.list = async () => [NAME];
    s.fs.lstat = async () => ({ isFile: false, birthtimeMs: 1, mtimeMs: 1, ctimeMs: 1 });
    s.fs.rm = async (f) => void removed.push(path.basename(f));
    await birthtimeReliable('/proj', { root: '/root', fs: s.fs });
    expect(removed).toHaveLength(1); // its own file
    expect(removed).not.toContain(NAME);
  });

  it('a file time in the future does not keep the answer from being saved', async () => {
    const t = 1_766_000_000_000;
    const s = stub();
    s.fs.list = async () => [NAME];
    s.fs.lstat = async () => ({ isFile: true, birthtimeMs: t + 60 * MIN, mtimeMs: t, ctimeMs: t });
    expect(await birthtimeReliable('/proj', { root: '/root', fs: s.fs, now: () => t })).toBe(true);
    expect(s.cache.value).toEqual({ 'v2:7': true });
  });

  it('errors while removing change nothing, and one bad file does not stop the next', async () => {
    const fail = async (): Promise<never> => {
      throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    };
    const noList = stub();
    noList.fs.list = fail;
    expect(await birthtimeReliable('/proj', { root: '/root', fs: noList.fs })).toBe(true);
    expect(noList.cache.value).toEqual({ 'v2:7': true });

    const s = stub();
    const removed: string[] = [];
    s.fs.list = async () => ['.claude-review-probe-1-nostat', '.claude-review-probe-1-norm', NAME];
    s.fs.lstat = async (f) => (f.endsWith('nostat') ? fail() : { isFile: true, birthtimeMs: 1, mtimeMs: 1, ctimeMs: 1 });
    s.fs.rm = async (f) => (f.endsWith('norm') ? fail() : void removed.push(path.basename(f)));
    expect(await birthtimeReliable('/proj', { root: '/root', fs: s.fs })).toBe(true);
    expect(s.cache.value).toEqual({ 'v2:7': true });
    expect(removed[0]).toBe(NAME);
    expect(removed).toHaveLength(2); // and its own file
  });
});

describe('birthtimeReliable in an unwritable folder', () => {
  const MIN = 60_000;
  const writes = (s: Stub) => s.calls.filter((c) => c === 'writeFile').length;

  it('an unwritable folder is probed once an hour, not on every call', async () => {
    const s = stub({ writeErr: true });
    let t = 1_766_000_000_000;
    const probe = () => birthtimeReliable('/proj', { root: '/root', fs: s.fs, now: () => t });
    expect(await probe()).toBe(false);
    t += 5 * MIN;
    expect(await probe()).toBe(false);
    expect(writes(s)).toBe(1);
    t += 56 * MIN; // 61 minutes after the first try
    expect(await probe()).toBe(false);
    expect(writes(s)).toBe(2);
    t += 5 * MIN;
    expect(await probe()).toBe(false);
    expect(writes(s)).toBe(2);
  });

  it('only that folder is remembered, not its device', async () => {
    const s = stub({ writeErr: 'EROFS' });
    await birthtimeReliable('/proj', { root: '/root', fs: s.fs });
    await birthtimeReliable('/other', { root: '/root', fs: s.fs });
    expect(writes(s)).toBe(2);
    expect(Object.keys(s.cache.value!)).toEqual(['denied']);
    expect(Object.keys(s.cache.value!.denied)).toHaveLength(2);
  });

  it('a known answer for the device wins over a remembered refusal', async () => {
    const s = stub({ writeErr: true });
    await birthtimeReliable('/proj', { root: '/root', fs: s.fs });
    s.cache.value = { ...s.cache.value, 'v2:7': true };
    expect(await birthtimeReliable('/proj', { root: '/root', fs: s.fs })).toBe(true);
    expect(writes(s)).toBe(1);
  });

  it('other write errors (disk full, name taken) are not remembered', async () => {
    for (const code of ['ENOSPC', 'EEXIST', 'EMFILE']) {
      const s = stub({ writeErr: code });
      await birthtimeReliable('/proj', { root: '/root', fs: s.fs });
      await birthtimeReliable('/proj', { root: '/root', fs: s.fs });
      expect(writes(s), code).toBe(2);
      expect(s.cache.value, code).toBeUndefined();
    }
  });

  it('a disk that takes a new file but refuses chmod, utimes or a change is remembered too', async () => {
    for (const step of ['chmod', 'utimes', 'append'] as const) {
      const s = stub({ stepErr: { step, code: 'EPERM' } });
      expect(await birthtimeReliable('/proj', { root: '/root', fs: s.fs })).toBe(false);
      expect(await birthtimeReliable('/proj', { root: '/root', fs: s.fs })).toBe(false);
      expect(writes(s), step).toBe(1);
      expect(s.calls.filter((c) => c === 'rm'), step).toHaveLength(1);
      expect(Object.keys(s.cache.value!), step).toEqual(['denied']);
    }
  });

  it('a step that fails for another reason (file in use, gone) is not remembered', async () => {
    for (const code of ['EBUSY', 'ENOENT']) {
      const s = stub({ stepErr: { step: 'utimes', code } });
      await birthtimeReliable('/proj', { root: '/root', fs: s.fs });
      await birthtimeReliable('/proj', { root: '/root', fs: s.fs });
      expect(writes(s), code).toBe(2);
      expect(s.cache.value, code).toBeUndefined();
    }
  });

  it('works on dev 0, where answers are not cached', async () => {
    const s = stub({ writeErr: true, dev: 0 });
    await birthtimeReliable('/proj', { root: '/root', fs: s.fs });
    await birthtimeReliable('/proj', { root: '/root', fs: s.fs });
    expect(writes(s)).toBe(1);
  });

  it('a time in the future (clock set back) does not count; old entries are removed', async () => {
    const t = 1_766_000_000_000;
    const s = stub({ writeErr: true, cached: { '9': true, denied: { '/long/ago': t - 2 * 60 * MIN, '/recent': t - MIN } } });
    await birthtimeReliable('/proj', { root: '/root', fs: s.fs, now: () => t + 10 * MIN });
    expect(await birthtimeReliable('/proj', { root: '/root', fs: s.fs, now: () => t })).toBe(false);
    expect(writes(s)).toBe(2);
    expect(s.cache.value!['9']).toBe(true);
    expect(Object.keys(s.cache.value!.denied)).toHaveLength(2);
    expect(Object.keys(s.cache.value!.denied)).toContain('/recent');
  });

  it('real fs: a refusal survives in the file next to the booleans, junk in it does not', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-bt-'));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-btroot-'));
    const file = path.join(root, 'fs-probe.json');
    try {
      const now = Date.now();
      fs.writeFileSync(file, JSON.stringify({ other: true, denied: { '/x': now, '/y': 'junk' } }));
      expect(typeof (await birthtimeReliable(dir, { root }))).toBe('boolean');
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      expect(j.other).toBe(true);
      expect(j.denied).toEqual({ '/x': now });
      expect(Object.keys(j)).toHaveLength(3);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
