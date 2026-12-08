import * as vscode from 'vscode';

/** Settings flipped (globally) while a review diff tab is open. */
const DIFF_SETTINGS: Record<string, boolean> = {
  'diffEditor.renderSideBySide': false,
  'diffEditor.codeLens': true,
};
export const SAVED_KEY = 'claudeReview.savedDiffSettings';
/** An owner whose last heartbeat is older than this is considered gone (crashed window). */
export const STALE_MS = 90_000;
export const HEARTBEAT_MS = 30_000;

/** What the user had before we flipped a key; `had: false` means the key was absent from user settings. */
interface Prior {
  had: boolean;
  value: unknown;
}
/** Shared across windows via globalState: who needs the flip, and what to restore. */
interface Record_ {
  owners: Record<string, number>;
  keys: Record<string, Prior>;
}

/**
 * Flips the two global `diffEditor.*` settings while at least one window has a review tab open and restores the
 * user's values when the last live owner leaves. Owners heartbeat; a stale owner (crashed window) does not count.
 */
export class DiffSettings implements vscode.Disposable {
  private chain: Promise<unknown> = Promise.resolve();
  private timer: ReturnType<typeof setInterval> | undefined;
  private open = false;

  constructor(
    private readonly state: vscode.Memento,
    private readonly windowId: string = vscode.env.sessionId,
    private readonly now: () => number = Date.now,
  ) {}

  /** Report whether this window has a review tab open: join/heartbeat as an owner, or leave (restoring if last). */
  sync(open: boolean): Promise<void> {
    this.open = open;
    if (open && !this.timer) {
      this.timer = setInterval(() => void this.sync(this.open), HEARTBEAT_MS);
      this.timer.unref?.();
    } else if (!open && this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    return this.enqueue(() => this.apply(open));
  }

  /** Leave as an owner now (restoring if this was the last live owner). Resolves when the settings are written. */
  release(): Promise<void> {
    return this.sync(false);
  }

  /** Stop heartbeating and leave best-effort. The returned promise from `release()` is the awaitable variant. */
  dispose(): void {
    void this.release();
  }

  private enqueue(fn: () => Promise<unknown>): Promise<void> {
    const run = this.chain.then(fn);
    this.chain = run.catch(() => undefined);
    return run.then(() => undefined);
  }

  private read(): Record_ | undefined {
    const raw = this.state.get<Partial<Record_>>(SAVED_KEY);
    if (!raw || typeof raw !== 'object') return undefined;
    return { owners: { ...(raw.owners ?? {}) }, keys: { ...(raw.keys ?? {}) } };
  }

  private async apply(open: boolean): Promise<void> {
    const t = this.now();
    const cfg = vscode.workspace.getConfiguration();
    let rec = this.read();
    let pruned = false;
    if (rec) {
      for (const [id, beat] of Object.entries(rec.owners)) {
        if (id !== this.windowId && t - beat >= STALE_MS) {
          delete rec.owners[id];
          pruned = true;
        }
      }
    }
    // A record whose keys are no longer flipped is a leftover (e.g. a stale globalState echo): start over.
    if (open && rec && !Object.keys(rec.keys).some((k) => cfg.inspect(k)?.globalValue === DIFF_SETTINGS[k])) rec = undefined;
    if (open) {
      if (!rec) {
        const keys: Record<string, Prior> = {};
        for (const [key, value] of Object.entries(DIFF_SETTINGS)) {
          if (cfg.get(key) === value) continue;
          const prior = cfg.inspect(key)?.globalValue;
          keys[key] = { had: prior !== undefined, value: prior };
        }
        if (Object.keys(keys).length === 0) return;
        rec = { owners: { [this.windowId]: t }, keys };
        await this.state.update(SAVED_KEY, rec); // record first: a crash can still restore
        for (const key of Object.keys(keys)) await cfg.update(key, DIFF_SETTINGS[key], vscode.ConfigurationTarget.Global);
      } else if (!pruned && t - (rec.owners[this.windowId] ?? -Infinity) < HEARTBEAT_MS / 3) {
        return; // fresh enough: avoid needless read-modify-write races with other windows
      } else {
        rec.owners[this.windowId] = t;
        await this.state.update(SAVED_KEY, rec);
      }
      return;
    }
    if (!rec) return;
    const wasOwner = this.windowId in rec.owners;
    delete rec.owners[this.windowId];
    if (Object.keys(rec.owners).length > 0) {
      if (wasOwner || pruned) await this.state.update(SAVED_KEY, rec);
      return;
    }
    for (const [key, prior] of Object.entries(rec.keys)) {
      // The user changed it during the review: their value wins.
      if (cfg.inspect(key)?.globalValue !== DIFF_SETTINGS[key]) continue;
      await cfg.update(key, prior.had ? prior.value : undefined, vscode.ConfigurationTarget.Global);
    }
    await this.state.update(SAVED_KEY, undefined);
  }
}
