import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { watchPlan, watchStorage } from '../../src/ui/watchPlan';

// Real watches; the wrapper only notes what was opened, reported and closed.
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  return { ...real, watch: vi.fn() };
});

interface Opened {
  dir: string;
  recursive: boolean;
  open: boolean;
}

let dir: string;
let baselines: string;
let opened: Opened[];
/** Full path of every event, as the watch that saw it named it. */
let seen: string[];
/** Recursive watches fail while true, like on a file system without them. */
let noRecursive: boolean;
let onEvent: ReturnType<typeof vi.fn<() => void>>;
let onGone: ReturnType<typeof vi.fn<() => void>>;
let logged: string[];
let handle: { close(): void } | undefined;

beforeEach(async () => {
  // The real path: on Windows libuv aborts the process when a watched folder is given by its short (8.3) name.
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cr-watch-')));
  baselines = path.join(dir, 'baselines');
  opened = [];
  seen = [];
  noRecursive = false;
  onEvent = vi.fn<() => void>();
  onGone = vi.fn<() => void>();
  logged = [];
  const real = await vi.importActual<typeof import('node:fs')>('node:fs');
  vi.mocked(fs.watch).mockReset();
  vi.mocked(fs.watch).mockImplementation(((target: string, opts: { recursive: boolean }, listener: fs.WatchListener<string>) => {
    if (opts.recursive && noRecursive) throw new Error('recursive watch unavailable');
    const w = real.watch(target, opts, listener);
    const o: Opened = { dir: target, recursive: opts.recursive, open: true };
    opened.push(o);
    w.on('change', (_event, name) => seen.push(path.join(target, String(name))));
    w.on('close', () => (o.open = false));
    return w;
  }) as unknown as typeof fs.watch);
});

afterEach(() => {
  handle?.close();
  handle = undefined;
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

const start = (platform: NodeJS.Platform) => (handle = watchStorage(dir, platform, onEvent, onGone, (m) => logged.push(m)));
const openDirs = () => opened.filter((o) => o.open).map((o) => o.dir);

/** Do `act`, wait until `file` is reported and `onEvent` ran, then let late events of this step pass. */
async function reports(file: string, act: () => void): Promise<void> {
  await new Promise((r) => setTimeout(r, 150));
  seen.length = 0;
  onEvent.mockClear();
  act();
  await vi.waitFor(() => {
    expect(seen).toContain(file);
    expect(onEvent).toHaveBeenCalled();
  }, 3000);
}

/** The way the hook replaces state.json. */
function replaceState(running: boolean): void {
  const file = path.join(dir, 'state.json');
  fs.writeFileSync(`${file}.1.tmp`, JSON.stringify({ running }));
  fs.renameSync(`${file}.1.tmp`, file);
}

describe('watchPlan', () => {
  it.each(['win32', 'darwin'] as const)('%s: the storage folder, recursive', (platform) => {
    expect(watchPlan(dir, platform)).toEqual([{ dir, recursive: true }]);
  });

  it('linux: the storage folder and baselines, not recursive', () => {
    expect(watchPlan(dir, 'linux')).toEqual([
      { dir, recursive: false },
      { dir: baselines, recursive: false },
    ]);
  });
});

describe('watchStorage', () => {
  it('linux plan: reports each replaced state.json and a new copy', async () => {
    replaceState(false);
    start('linux');
    expect(opened.map((o) => [o.dir, o.recursive])).toEqual([[dir, false], [baselines, false]]);
    await reports(path.join(dir, 'state.json'), () => replaceState(true));
    await reports(path.join(dir, 'state.json'), () => replaceState(false));
    const copy = path.join(baselines, 'a.json');
    await reports(copy, () => fs.writeFileSync(copy, '{}'));
    expect(logged).toEqual([]);
  });

  it('linux plan: reports new copies after baselines was deleted and made again, twice', async () => {
    start('linux');
    for (const name of ['a.json', 'b.json']) {
      await reports(baselines, () => fs.rmSync(baselines, { recursive: true }));
      await reports(baselines, () => fs.mkdirSync(baselines));
      await vi.waitFor(() => expect(openDirs()).toEqual([dir, baselines]), 3000);
      const copy = path.join(baselines, name);
      await reports(copy, () => fs.writeFileSync(copy, '{}'));
    }
    expect(openDirs()).toEqual([dir, baselines]);
    expect(onGone).not.toHaveBeenCalled();
  });

  it('linux plan: does not make a deleted baselines folder again', async () => {
    start('linux');
    await reports(baselines, () => fs.rmSync(baselines, { recursive: true }));
    await new Promise((r) => setTimeout(r, 150));
    expect(fs.existsSync(baselines)).toBe(false);
  });

  it('close ends every watch, also a renewed one', async () => {
    const w = start('linux');
    await reports(baselines, () => fs.rmSync(baselines, { recursive: true }));
    await reports(baselines, () => fs.mkdirSync(baselines));
    await vi.waitFor(() => expect(openDirs()).toEqual([dir, baselines]), 3000);
    expect(opened.filter((o) => o.dir === baselines).length).toBeGreaterThan(1);
    w.close();
    await vi.waitFor(() => expect(openDirs()).toEqual([]));
    onEvent.mockClear();
    const count = opened.length;
    fs.writeFileSync(path.join(baselines, 'a.json'), '{}');
    fs.rmSync(baselines, { recursive: true });
    await new Promise((r) => setTimeout(r, 150));
    expect(onEvent).not.toHaveBeenCalled();
    expect(opened.length).toBe(count);
  });

  it.each(['win32', 'darwin'] as const)('%s: one recursive watch, never renewed', async (platform) => {
    start(platform);
    expect(fs.existsSync(baselines)).toBe(false);
    fs.mkdirSync(baselines);
    await vi.waitFor(() => expect(onEvent).toHaveBeenCalled(), 3000);
    fs.rmSync(baselines, { recursive: true });
    await new Promise((r) => setTimeout(r, 150));
    expect(opened.map((o) => [o.dir, o.recursive])).toEqual([[dir, true]]);
  });

  // Clean Up in another window: renamed aside, then removed. On Windows a watch on the deleted folder floods events. This
  // system's own plan: Windows does not rename a folder with a watch inside it. macOS: what it reports is not known.
  it.skipIf(process.platform === 'darwin')('a storage folder deleted by another process is reported once, and every watch is closed', async () => {
    fs.mkdirSync(baselines);
    start(process.platform);
    await new Promise((r) => setTimeout(r, 150));
    const aside = `${dir}.deleting-1`;
    fs.renameSync(dir, aside);
    fs.rmSync(aside, { recursive: true });
    await vi.waitFor(() => expect(onGone).toHaveBeenCalled(), 3000);
    onEvent.mockClear();
    await new Promise((r) => setTimeout(r, 150));
    expect(onGone).toHaveBeenCalledTimes(1);
    expect(onEvent).not.toHaveBeenCalled();
    expect(openDirs()).toEqual([]);
    expect(fs.existsSync(dir)).toBe(false);
  });

  it.each(['darwin', 'linux'] as const)('%s plan: a late report about a folder that is still there is not a deletion', async (platform) => {
    const listeners = new Map<string, fs.WatchListener<string>>();
    vi.mocked(fs.watch).mockImplementation(((target: string, _opts: unknown, listener: fs.WatchListener<string>) => {
      listeners.set(target, listener);
      opened.push({ dir: target, recursive: false, open: true });
      return { close: () => undefined, on: () => undefined };
    }) as unknown as typeof fs.watch);
    start(platform);
    const count = opened.length;
    listeners.get(dir)!('rename', path.basename(dir));
    listeners.get(baselines)?.('rename', 'baselines');
    expect(onGone).not.toHaveBeenCalled();
    expect(opened).toHaveLength(count);
    fs.rmSync(dir, { recursive: true });
    fs.mkdirSync(dir); // another folder with the same name
    listeners.get(dir)!('rename', path.basename(dir));
    expect(onGone).toHaveBeenCalledTimes(1);
  });

  it('uses the linux plan where a recursive watch fails', () => {
    noRecursive = true;
    start('win32');
    expect(opened.map((o) => [o.dir, o.recursive])).toEqual([[dir, false], [baselines, false]]);
    expect(logged).toEqual([]);
  });

  it('logs a storage folder that cannot be watched and does not throw', () => {
    vi.mocked(fs.watch).mockImplementation(() => {
      throw new Error('no space left for watches');
    });
    start('linux');
    expect(logged).toEqual([`cannot watch ${dir}: no space left for watches`]);
  });
});
