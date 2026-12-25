import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { StaleHunkError, applyAccept, applyReject } from '../core/apply';
import { computeHunks } from '../core/diff';
import { decodeBaseline, decodeTextBuffer, dominantEol, encodeText, sameIgnoringEol, withEol, type TextEncoding } from '../core/text';
import { writeBaseline as createBaseline } from '../hook/capture';
import { readState, readTurn } from '../hook/state';
import { plural } from '../shared/plural';
import { retryTransient } from '../shared/retry';
import { readChanges } from '../shared/changes';
import { deleteBaselineFile, INLINE_EDIT_SESSION } from '../shared/keep';
import { baselinePath, fileId, toRelPath } from '../shared/paths';
import { isBaselineRecord, isNewerRecord, MSG_NEWER_DATA } from '../shared/record';
import type { BaselineRecord, FileKind, FileStatus, Hunk, PendingFile, ReviewState } from '../shared/types';
import { hasNewerHistory } from './history';
import { nodeFileIO, type CurrentFileIO } from './io';
import { applyRestore, planRestore, putBackFolders, removeEmptyFolders, type RestorePlan, type RestoreResult } from './restore';

/**
 * How long a copy waits for its edit when nobody reported the end of the turn: Claude may be waiting for a permission.
 * Not longer: until then, the user's own changes to that file show up as Claude's.
 */
const WAITING_EDIT_MS = 86_400_000;
/** How long a copy captured after the last turn ended waits for its edit. */
const LATE_COPY_MS = 10 * 60_000;
/** How long a copy made for an edit from the editor waits for that edit: it is saved right after the copy is made. */
const INLINE_EDIT_MS = 60_000;
/** Copies that Keep All deletes at the same time. */
const KEEP_GROUP = 16;

/** Thrown by every mutating operation while Claude is running (state.json running=true). */
export class ReviewLockedError extends Error {
  constructor(message = 'Review is locked while Claude is running') {
    super(message);
    this.name = 'ReviewLockedError';
    Object.setPrototypeOf(this, ReviewLockedError.prototype);
  }
}

/** Thrown when an operation targets a file with no readable baseline (none, or hook mid-write). */
export class BaselineUnavailableError extends Error {
  constructor(relPath: string, reason: 'missing' | 'not-ready' | 'newer') {
    super(
      reason === 'missing'
        ? `No pending review for ${relPath}`
        : reason === 'newer'
          ? `${relPath}: ${MSG_NEWER_DATA}`
          : `Baseline for ${relPath} is not readable yet; try again`,
    );
    this.name = 'BaselineUnavailableError';
    Object.setPrototypeOf(this, BaselineUnavailableError.prototype);
  }
}

/** AggregateError from acceptAll/rejectAll; relPaths[i] is the file errors[i] belongs to. */
export class BatchError extends AggregateError {
  readonly relPaths: string[];
  constructor(errors: unknown[], relPaths: string[], message: string) {
    super(errors, message);
    this.name = 'BatchError';
    this.relPaths = relPaths;
    Object.setPrototypeOf(this, BatchError.prototype);
  }
}

interface Analysis {
  resolved: boolean;
  status: FileStatus;
  /** Baseline / current as text; undefined when that side is binary. Missing file = ''. */
  baseText: string | undefined;
  curText: string | undefined;
  isBinary: boolean;
  kind: FileKind;
  /** How the text sides are stored on disk (UTF-16 keeps its BOM); utf8 when neither side has a BOM. */
  enc: TextEncoding;
  hunks: Hunk[];
}

function errCode(e: unknown): string | undefined {
  return (e as NodeJS.ErrnoException | undefined)?.code;
}

/**
 * The folder is unlocked and the copy in `file` equals the file, but the edit it was made for can still land:
 * - Captured after the unlock, and lately: a background agent goes on after Esc or Stop.
 * - A session that changes this file (the copy's own, or one noted next to it) is in the same turn as then, and no hook of
 *   its own ended that turn: it may wait for a permission. Until its next prompt or SessionEnd, or for a day.
 */
async function editMayStillLand(storageDir: string, file: string, rec: BaselineRecord, state: ReviewState): Promise<boolean> {
  const captured = Date.parse(rec.capturedAt); // NaN (no readable time), or in the future: no
  const age = Date.now() - captured;
  // Such a copy equals the file for a moment, and a folder without hooks has no state that would protect it.
  if (rec.sessionId === INLINE_EDIT_SESSION && age >= 0 && age < INLINE_EDIT_MS) return true;
  if (captured > Date.parse(state.updatedAt) && age >= 0 && age < LATE_COPY_MS) return true;
  try {
    const own = rec.sessionId ? state.turns?.[rec.sessionId] : undefined;
    if (own && (own.open || own.unreported) && captured >= own.startedAt && age < WAITING_EDIT_MS) return true;
    for (const c of await readChanges(file, rec.capturedAt)) {
      if (Date.now() - c.at >= WAITING_EDIT_MS) continue;
      const t = c.home === storageDir ? state.turns?.[c.id] : await readTurn(c.home, c.id);
      if (t === 'unreadable' || (t && (t.open || t.unreported) && c.turn === t.startedAt)) return true;
    }
    return false;
  } catch {
    return true; // the notes cannot be read now: the next refresh looks again
  }
}

function utf16Only(d: ReturnType<typeof decodeTextBuffer>): ReturnType<typeof decodeTextBuffer> {
  return d && d.encoding !== 'utf8' ? d : undefined;
}

/** Bytes for the file / baseline: a plain string for utf8, BOM-prefixed bytes for UTF-16. */
function toDisk(text: string, enc: TextEncoding): string | Buffer {
  return enc === 'utf8' ? text : encodeText(text, enc);
}

/** Baseline record holding `text` in the file's encoding. */
function recordWith(rec: BaselineRecord, text: string, enc: TextEncoding): BaselineRecord {
  return enc === 'utf8'
    ? { ...rec, isBinary: false, encoding: 'utf8', content: text }
    : { ...rec, isBinary: false, encoding: 'base64', content: encodeText(text, enc).toString('base64') };
}

/** Pure classification of one baseline against the current bytes. */
function analyze(rec: BaselineRecord, cur: Buffer | undefined): Analysis {
  const present = cur !== undefined;
  const decoded = decodeBaseline(rec);
  const baseBytes = typeof decoded === 'string' ? Buffer.from(decoded, 'utf8') : decoded;
  const sameBytes = (!rec.existed && !present) || (rec.existed && present && baseBytes.equals(cur));

  const status: FileStatus = !rec.existed && present ? 'added' : rec.existed && !present ? 'deleted' : 'modified';
  // UTF-16 (BOM) baselines are stored as raw bytes (base64); decide "text" here, not at capture.
  const baseDec =
    !rec.existed
      ? { encoding: undefined, text: rec.content }
      : !rec.isBinary && rec.encoding === 'utf8'
        ? { encoding: 'utf8' as const, text: rec.content }
        : rec.encoding === 'base64'
        ? utf16Only(decodeTextBuffer(baseBytes))
        : undefined;
  const curDec = cur === undefined ? { encoding: undefined, text: '' } : decodeTextBuffer(cur);
  const baseText = baseDec?.text;
  const curText = curDec?.text;
  // One encoding per file: a UTF-16 <-> UTF-8 switch is not diffed as text.
  const mismatch = !!baseDec?.encoding && !!curDec?.encoding && baseDec.encoding !== curDec.encoding;
  const isBinary = baseText === undefined || curText === undefined || mismatch;
  const enc: TextEncoding = baseDec?.encoding ?? curDec?.encoding ?? 'utf8';
  // A file whose only difference is its line endings has nothing to review (the diff ignores them too).
  const resolved = sameBytes || (rec.existed && present && !isBinary && sameIgnoringEol(baseText, curText));
  const hunks = isBinary || resolved ? [] : computeHunks(baseText, curText);
  // `binary`: real binary content (a binary baseline, or NUL bytes in the first 8 KB, that is not UTF-16 text).
  // `undecodable`: no hunks for another reason (an encoding switch, odd UTF-16) and it stays in the main list.
  let kind: FileKind = 'text';
  if (isBinary) {
    // Real binary content has a NUL byte in its first 8 KB; legacy-encoded text (Shift-JIS, CP1252...) has none.
    const baseBinary = rec.existed && baseDec === undefined && baseBytes.subarray(0, 8192).includes(0);
    const curBinary = cur !== undefined && curDec === undefined && cur.subarray(0, 8192).includes(0);
    kind = baseBinary || curBinary ? 'binary' : 'undecodable';
  }
  return { resolved, status, baseText, curText, isBinary, kind, enc, hunks };
}

/** Whether the path, or a folder on the way to it from `projectDir`, is a symbolic link (or a Windows junction). */
export async function goesThroughLink(projectDir: string, relPath: string): Promise<boolean> {
  let p = projectDir;
  for (const part of relPath.split('/')) {
    p = path.join(p, part);
    try {
      if ((await fsp.lstat(p)).isSymbolicLink()) return true;
    } catch (e) {
      if (errCode(e) === 'ENOENT') return false;
      throw e;
    }
  }
  return false;
}

/**
 * Turns saved baselines + current files into pending files and performs every Accept/Reject.
 *
 * - Mutating ops run one at a time (promise-chain mutex). Each op refreshes first (Keep All only when a turn has
 *   started or ended since the last refresh), throws ReviewLockedError while running, and refreshes again afterwards.
 * - Hunk ops never use the cached `files`: they re-read baseline + current, recompute hunks,
 *   look up the id (missing = StaleHunkError) and apply to the very string they diffed.
 * - `refresh()` calls are serialized among themselves (separate chain, so an op calling
 *   refresh cannot deadlock). Listeners fire after every completed refresh.
 */
export class ReviewStore {
  private readonly projectDir: string;
  private readonly storageDir: string;
  private readonly io: CurrentFileIO;
  private readonly log: (message: string) => void;
  private readonly loggedInvalid = new Set<string>();
  private _newerData = false;
  /** Looked for again only after a turn has started or ended: every prompt of the history is read for it. */
  private newerHistory: { at: string; found: boolean } | undefined;
  /** Files the running op read with forWrite; released when it ends (Keep and failed ops never write them). */
  private readonly opReads = new Set<string>();
  private _files: readonly PendingFile[] = [];
  private _running = false;
  /** Keep, Undo and Restore operations that wait or run. */
  private ops = 0;
  /** At least one refresh has completed, so `files` is a real list. */
  private refreshed = false;
  private _stateUpdatedAt = '';
  private _turnStartedAt: number | undefined;
  private baseTexts = new Map<string, string>();
  private readonly listeners = new Set<() => void>();
  private opChain: Promise<unknown> = Promise.resolve();
  private refreshChain: Promise<unknown> = Promise.resolve();

  constructor(opts: { projectDir: string; storageDir: string; io: CurrentFileIO; log?: (message: string) => void }) {
    this.log = opts.log ?? (() => undefined);
    this.projectDir = opts.projectDir;
    this.storageDir = opts.storageDir;
    this.io = opts.io;
  }

  get files(): readonly PendingFile[] {
    return this._files;
  }

  get running(): boolean {
    return this._running;
  }

  /**
   * A newer version of Claude Reviewer saved data of this folder. That data is not listed and not touched; the user has to
   * be told (MSG_NEWER_DATA).
   */
  get newerData(): boolean {
    return this._newerData;
  }

  /** A Keep, Undo or Restore waits or runs, up to and including the refresh after it. */
  get busy(): boolean {
    return this.ops > 0;
  }

  /** `updatedAt` of the last read state.json; changes whenever a turn starts or stops. */
  get stateUpdatedAt(): string {
    return this._stateUpdatedAt;
  }

  /** Epoch ms of the UserPromptSubmit that began the current (or last) turn; undefined for a state from an older hook. */
  get turnStartedAt(): number | undefined {
    return this._turnStartedAt;
  }

  onDidChange(listener: () => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => void this.listeners.delete(listener) };
  }

  /** Baseline text of a pending text file; undefined for binary or unknown files. */
  baselineText(relPath: string): string | undefined {
    return this.baseTexts.get(relPath);
  }

  refresh(): Promise<void> {
    const p = this.refreshChain.then(() => this.doRefresh());
    this.refreshChain = p.catch(() => undefined);
    return p;
  }

  acceptHunk(relPath: string, hunkId: string): Promise<void> {
    return this.mutate(async () => {
      const { rec, a } = await this.loadLive(relPath);
      const hunk = this.findHunk(a, hunkId);
      const next = applyAccept(a.baseText!, hunk);
      if (sameIgnoringEol(next, a.curText!)) {
        // Baseline caught up with current (incl. accepting an addition or a deletion).
        await this.deleteBaseline(relPath);
        return;
      }
      await this.writeBaseline(relPath, recordWith(rec, next, a.enc));
    });
  }

  rejectHunk(relPath: string, hunkId: string): Promise<void> {
    return this.mutate(async () => {
      const { rec, a, abs } = await this.loadLive(relPath);
      const found = this.findHunk(a, hunkId);
      // Restored lines take the file's current line ending when Claude changed it, so Undo never mixes CRLF and LF.
      const eol = dominantEol(a.curText!);
      const hunk = dominantEol(a.baseText!) === eol ? found : { ...found, baseLines: found.baseLines.map((l) => withEol(l, eol)) };
      const next = applyReject(a.curText!, hunk);
      if (sameIgnoringEol(next, a.baseText!) && !rec.existed) {
        // Every line of an added file rejected: reject the addition itself.
        await this.io.remove(abs);
        await this.deleteBaseline(relPath);
        return;
      }
      await this.io.write(abs, toDisk(next, a.enc));
      if (sameIgnoringEol(next, a.baseText!)) await this.deleteBaseline(relPath);
    });
  }

  acceptFile(relPath: string): Promise<void> {
    return this.mutate(() => this.acceptFileUnlocked(relPath));
  }

  rejectFile(relPath: string): Promise<void> {
    return this.mutate(() => this.rejectFileUnlocked(relPath));
  }

  acceptAll(): Promise<void> {
    return this.mutate(() => this.keepListed(), { trustList: true });
  }

  rejectAll(): Promise<void> {
    return this.mutate(() => this.forEachFile('reject', (rel) => this.rejectFileUnlocked(rel)));
  }

  /** Keep / Undo every binary file of this folder (also those the Review tab hides). */
  acceptBinaries(): Promise<void> {
    return this.mutate(() => this.keepListed(true), { trustList: true });
  }

  rejectBinaries(): Promise<void> {
    return this.mutate(() => this.forEachFile('reject', (rel) => this.rejectFileUnlocked(rel), true));
  }

  /** What going back to before a prompt (or a restore) would do. Changes nothing. */
  async previewRestore(turnId: string): Promise<RestorePlan> {
    await this.refuseNewerHistory();
    return planRestore({ projectDir: this.projectDir, storageDir: this.storageDir, turnId, io: this.io });
  }

  /** Runs one at a time with Keep and Undo. */
  async restore(plan: RestorePlan, o: { skipEdited: boolean; at?: number }): Promise<RestoreResult> {
    let result: RestoreResult | undefined;
    await this.mutate(async () => {
      await this.refuseNewerHistory();
      result = await applyRestore(plan, { projectDir: this.projectDir, storageDir: this.storageDir, ...o, io: this.io, log: this.log });
    });
    return result!;
  }

  /**
   * Save `content` as the state Undo goes back to, before the extension itself changes the file (undefined: there was no
   * file). An older copy wins; it takes over `sessionId`, so that the next prompt of the session that made it does not
   * keep it together with the new change.
   */
  async recordBaseline(relPath: string, content: Buffer | undefined, sessionId: string): Promise<'created' | 'exists'> {
    let result: 'created' | 'exists' = 'exists';
    await this.mutate(async () => {
      const abs = this.absPathFor(relPath);
      if (abs === undefined) throw new Error(`${relPath} is not a file of this folder`);
      if (await goesThroughLink(this.projectDir, relPath)) throw new Error(`${relPath} goes through a symbolic link`);
      const mode = process.platform === 'win32' ? undefined : await fsp.lstat(abs).then((st) => st.mode & 0o777, () => undefined);
      result = await createBaseline(this.projectDir, this.storageDir, relPath, content, sessionId, { mode });
      if (result === 'created') return;
      const rec = await this.readRecordFile(baselinePath(this.storageDir, relPath));
      if (rec === undefined) throw new BaselineUnavailableError(relPath, 'missing');
      if (typeof rec === 'string') throw new BaselineUnavailableError(relPath, rec === 'newer' ? 'newer' : 'not-ready');
      if (rec.sessionId !== sessionId) await this.writeBaseline(relPath, { ...rec, sessionId });
    });
    return result;
  }

  /** Take back a copy that recordBaseline made for a change that did not happen: only while the file still equals it. */
  dropBaseline(relPath: string, sessionId: string): Promise<void> {
    return this.mutate(async () => {
      const abs = this.absPathFor(relPath);
      if (abs === undefined) return;
      const rec = await this.readRecordFile(baselinePath(this.storageDir, relPath));
      if (rec === undefined || typeof rec === 'string' || rec.sessionId !== sessionId) return;
      const decoded = decodeBaseline(rec);
      const base = typeof decoded === 'string' ? Buffer.from(decoded, 'utf8') : decoded;
      const equals = (b: Buffer | undefined) => (rec.existed ? b !== undefined && base.equals(b) : b === undefined);
      // The disk, and also what an editor holds: unsaved text could still be saved over the file.
      if (equals(await nodeFileIO.read(abs)) && equals(await this.io.read(abs))) await this.deleteBaseline(relPath);
    });
  }

  // ---- internals ----

  /** `trustList`: skip the refresh before the op when no turn has started or ended since the last one. */
  private mutate(fn: () => Promise<void>, opts: { trustList?: boolean } = {}): Promise<void> {
    this.ops++;
    const run = this.opChain.then(async () => {
      if (!(opts.trustList && (await this.listIsCurrent()))) await this.refresh();
      if (this._running) throw new ReviewLockedError();
      try {
        await fn();
      } catch (e) {
        await this.refresh().catch(() => undefined);
        throw e;
      } finally {
        for (const abs of this.opReads) this.io.release?.(abs);
        this.opReads.clear();
      }
      // The op succeeded: a failing follow-up refresh must not turn it into a reported failure.
      await this.refresh().catch((e) => this.log(`refresh after operation failed: ${e instanceof Error ? e.message : String(e)}`));
    });
    this.opChain = run.catch(() => undefined).then(() => void this.ops--);
    return run;
  }

  private async listIsCurrent(): Promise<boolean> {
    if (!this.refreshed || this._running) return false;
    const state = await readState(this.storageDir);
    return !state.running && state.updatedAt === this._stateUpdatedAt;
  }

  /**
   * Keep every listed file. Keep only deletes copies and never touches a file, so nothing is read or compared again: with
   * hundreds of files that took seconds. A change that is not in the list yet stays pending.
   */
  private async keepListed(binariesOnly = false): Promise<void> {
    const listed = this._files.filter((f) => !binariesOnly || f.kind === 'binary').map((f) => f.relPath);
    const errors: unknown[] = [];
    const relPaths: string[] = [];
    for (let i = 0; i < listed.length; i += KEEP_GROUP) {
      if ((await readState(this.storageDir)).running) {
        errors.push(new ReviewLockedError());
        relPaths.push(listed[i]);
        break;
      }
      const group = listed.slice(i, i + KEEP_GROUP);
      const results = await Promise.allSettled(group.map((rel) => this.deleteBaseline(rel)));
      results.forEach((res, k) => {
        if (res.status === 'fulfilled') return;
        errors.push(res.reason);
        relPaths.push(group[k]);
      });
    }
    if (errors.length > 0) throw new BatchError(errors, relPaths, `Failed to accept ${errors.length} of ${plural(listed.length, 'file')}`);
  }

  private async forEachFile(verb: string, op: (relPath: string) => Promise<void>, binariesOnly = false): Promise<void> {
    // New files go first: one can stand in the way of an old file (in a folder that took its place).
    const files = this._files.filter((f) => !binariesOnly || f.kind === 'binary');
    const snapshot = [...files.filter((f) => f.status === 'added'), ...files.filter((f) => f.status !== 'added')].map((f) => f.relPath);
    const errors: unknown[] = [];
    const relPaths: string[] = [];
    for (const rel of snapshot) {
      if ((await readState(this.storageDir)).running) {
        errors.push(new ReviewLockedError());
        relPaths.push(rel);
        break;
      }
      try {
        await op(rel);
      } catch (e) {
        errors.push(e);
        relPaths.push(rel);
      }
    }
    if (errors.length > 0) {
      throw new BatchError(errors, relPaths, `Failed to ${verb} ${errors.length} of ${plural(snapshot.length, 'file')}`);
    }
  }

  private async acceptFileUnlocked(relPath: string): Promise<void> {
    await this.loadLive(relPath); // must exist and be readable
    await this.deleteBaseline(relPath);
  }

  private async rejectFileUnlocked(relPath: string): Promise<void> {
    const { rec, abs } = await this.loadLive(relPath);
    if (!rec.existed) await this.io.remove(abs);
    else {
      // Claude may have put a folder in the place of the file. An empty one makes way; one with files in it is an error.
      const isFolder = await fsp.lstat(abs).then((st) => st.isDirectory(), () => false);
      const folders = isFolder ? await removeEmptyFolders(abs) : [];
      try {
        await this.io.write(abs, decodeBaseline(rec), rec.mode === undefined ? undefined : { mode: rec.mode });
      } catch (e) {
        await putBackFolders(folders);
        throw e;
      }
    }
    await this.deleteBaseline(relPath);
  }

  private findHunk(a: Analysis, hunkId: string): Hunk {
    const hunk = a.isBinary ? undefined : a.hunks.find((h) => h.id === hunkId);
    if (!hunk) throw new StaleHunkError();
    return hunk;
  }

  /** Restore works out each file from every later prompt. One that cannot be read here could be overwritten. */
  private async refuseNewerHistory(): Promise<void> {
    if (await hasNewerHistory(this.storageDir)) throw new Error(MSG_NEWER_DATA);
  }

  private absPathFor(relPath: string): string | undefined {
    const abs = path.join(this.projectDir, relPath);
    return toRelPath(this.projectDir, abs) === relPath ? abs : undefined;
  }

  /** Parse one baseline file; undefined when missing, 'invalid' when unparsable / wrong shape, 'newer' when a newer version made it. */
  private async readRecordFile(file: string): Promise<BaselineRecord | 'invalid' | 'newer' | undefined> {
    let text: string;
    try {
      text = await retryTransient(() => fsp.readFile(file, 'utf8'));
    } catch (e) {
      if (errCode(e) === 'ENOENT') return undefined;
      throw e;
    }
    try {
      const parsed: unknown = JSON.parse(text);
      if (isNewerRecord(parsed)) return 'newer';
      if (!isBaselineRecord(parsed)) return 'invalid';
      if (path.basename(file) !== `${fileId(parsed.relPath)}.json`) return 'invalid';
      if (this.absPathFor(parsed.relPath) === undefined) return 'invalid';
      return parsed;
    } catch {
      return 'invalid'; // hook may be mid-write: not ready
    }
  }

  /** Fresh baseline + current for one file, read inside the calling op. */
  private async loadLive(relPath: string): Promise<{ rec: BaselineRecord; a: Analysis; abs: string }> {
    const rec = await this.readRecordFile(baselinePath(this.storageDir, relPath));
    if (rec === undefined) throw new BaselineUnavailableError(relPath, 'missing');
    if (typeof rec === 'string') throw new BaselineUnavailableError(relPath, rec === 'newer' ? 'newer' : 'not-ready');
    const abs = this.absPathFor(rec.relPath)!;
    this.opReads.add(abs);
    const a = analyze(rec, await this.io.read(abs, { forWrite: true }));
    return { rec, a, abs };
  }

  private async writeBaseline(relPath: string, rec: BaselineRecord): Promise<void> {
    const target = baselinePath(this.storageDir, relPath);
    const tmp = `${target}.tmp`;
    await retryTransient(() => fsp.writeFile(tmp, JSON.stringify(rec)));
    // A concurrent refresh reading the target makes rename fail with EPERM on Windows.
    await retryTransient(() => fsp.rename(tmp, target));
  }

  private async deleteBaseline(relPath: string): Promise<void> {
    await deleteBaselineFile(baselinePath(this.storageDir, relPath));
  }

  private async doRefresh(): Promise<void> {
    const state = await readState(this.storageDir);
    const running = state.running;
    const dir = path.join(this.storageDir, 'baselines');
    let names: string[] = [];
    try {
      names = await fsp.readdir(dir);
    } catch (e) {
      if (errCode(e) !== 'ENOENT') throw e;
    }

    const files: PendingFile[] = [];
    const baseTexts = new Map<string, string>();
    let newer = false;
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const file = path.join(dir, name);
      const rec = await this.readRecordFile(file);
      if (rec === undefined) continue; // gone
      if (rec === 'newer') {
        newer = true;
        continue;
      }
      if (rec === 'invalid') {
        // Corrupt or hook mid-write: skip, keep the file; log once per name.
        if (!this.loggedInvalid.has(name)) {
          this.loggedInvalid.add(name);
          this.log(`skipping unreadable baseline ${name}`);
        }
        continue;
      }
      this.loggedInvalid.delete(name);
      const abs = this.absPathFor(rec.relPath)!;
      const a = analyze(rec, await this.io.read(abs));
      if (a.resolved) {
        // While Claude runs, a just-captured baseline equals current until the edit lands:
        // keep it (hidden) so the edit is still reviewed.
        // Re-read state right before deleting: a turn may have started since the top of this
        // refresh (its PreToolUse baseline equals current until the edit lands).
        if (!running && !(await editMayStillLand(this.storageDir, file, rec, state))) {
          const now = await readState(this.storageDir);
          if (!now.running && now.updatedAt === state.updatedAt) {
            await deleteBaselineFile(file);
          }
        }
        continue;
      }
      files.push({ relPath: rec.relPath, absPath: abs, status: a.status, isBinary: a.isBinary, kind: a.kind, hunks: a.hunks });
      if (!a.isBinary && a.baseText !== undefined) baseTexts.set(rec.relPath, a.baseText);
    }
    if (this.newerHistory?.at !== state.updatedAt) this.newerHistory = { at: state.updatedAt, found: await hasNewerHistory(this.storageDir) };
    this._newerData = newer || this.newerHistory.found;
    files.sort((x, y) => (x.relPath < y.relPath ? -1 : x.relPath > y.relPath ? 1 : 0));

    this._files = files;
    this.refreshed = true;
    this._running = running;
    this._stateUpdatedAt = state.updatedAt;
    this._turnStartedAt = state.turnStartedAt;
    this.baseTexts = baseTexts;
    for (const l of [...this.listeners]) {
      try {
        l();
      } catch {
        // a faulty listener must not break refresh
      }
    }
  }
}
