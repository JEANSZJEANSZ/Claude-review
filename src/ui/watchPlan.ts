import * as fs from 'node:fs';
import * as path from 'node:path';

const BASELINES = 'baselines';

export interface WatchTarget {
  dir: string;
  recursive: boolean;
}

/**
 * The folders to watch for one storage dir. The Review tab depends on state.json and `baselines/*.json` only.
 * On Linux Node builds a recursive watch itself: before Node 24.22 (VS Code 1.144) it can miss a state.json replaced by
 * rename and watches every file in shadow.git; later versions still watch every folder in it.
 */
export function watchPlan(storageDir: string, platform: NodeJS.Platform): WatchTarget[] {
  if (platform !== 'linux') return [{ dir: storageDir, recursive: true }];
  return [
    { dir: storageDir, recursive: false },
    { dir: path.join(storageDir, BASELINES), recursive: false },
  ];
}

/**
 * True for an `fs.watch` event about the watched folder itself: it was deleted or renamed. A watch that stays open then
 * is dead, and on Windows it reports the same event without end.
 */
export function folderGone(event: string, name: string | null, dir: string): boolean {
  return event === 'rename' && !!name && path.basename(name) === path.basename(dir);
}

/**
 * Watch a storage dir (made if missing) until `close`. Where a recursive watch fails, the Linux plan is used.
 * `onGone`: the storage dir itself was deleted or renamed (Clean Up in another window). All watches are closed then, and
 * `onEvent` is not called any more. Never throws: a dir that cannot be watched is logged.
 */
export function watchStorage(storageDir: string, platform: NodeJS.Platform, onEvent: () => void, onGone: () => void, log: (message: string) => void): { close(): void } {
  /** Keyed by dir: starting a dir again replaces its watch. */
  const watchers = new Map<string, fs.FSWatcher>();
  const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

  const start = ({ dir, recursive }: WatchTarget): void => {
    watchers.get(dir)?.close();
    watchers.delete(dir);
    const w = fs.watch(dir, { recursive }, (event, name) => {
      if (dir === storageDir && folderGone(event, name, dir)) {
        close();
        onGone();
        return;
      }
      // `baselines` was deleted or made: a watch on a deleted folder stays dead (and floods events on Windows), so watch
      // the one that is there now. Both watches can report it; its own watch gives a full path on Windows.
      if (!recursive && event === 'rename' && (!name || path.basename(name) === BASELINES)) renewBaselines();
      onEvent();
    });
    w.on('error', (err) => log(`watch error ${dir}: ${err.message}`));
    watchers.set(dir, w);
  };

  const close = (): void => {
    for (const w of watchers.values()) w.close();
    watchers.clear();
  };

  const startAll = (plan: WatchTarget[]): void => {
    for (const { dir } of plan) fs.mkdirSync(dir, { recursive: true });
    for (const target of plan) start(target);
  };

  const renewBaselines = (): void => {
    const dir = path.join(storageDir, BASELINES);
    try {
      start({ dir, recursive: false });
    } catch (e) {
      // Missing: do not make it, the storage dir may be on its way out. The storage dir's watch reports when it is back.
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log(`cannot watch ${dir}: ${message(e)}`);
    }
  };

  try {
    const plan = watchPlan(storageDir, platform);
    try {
      startAll(plan);
    } catch (e) {
      if (!plan[0].recursive) throw e;
      startAll(watchPlan(storageDir, 'linux'));
    }
  } catch (e) {
    log(`cannot watch ${storageDir}: ${message(e)}`);
  }

  return { close };
}
