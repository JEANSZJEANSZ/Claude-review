// Writes the history of a folder: per turn, a copy of each file as it was before the turn first touched it (format:
// src/shared/history.ts). Nothing here may fail a Claude call, so every function catches its own errors and logs them.
// No lock is needed for a copy: it is created exclusively, and the first one wins.
import crypto from 'node:crypto';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { contentTime, copyPath, historyDir, parseTurnRecord, turnDir, turnIdOf, turnPath } from '../shared/history';
import { baselinePath, storageDirFor, toRelPath } from '../shared/paths';
import { isBaselineRecord, recordHash, sha256 } from '../shared/record';
import { retryTransient } from '../shared/retry';
import type { BaselineRecord, TurnEntry, TurnRecord } from '../shared/types';
import { listTurns, readCopyFile, type StoredTurn } from '../store/history';
import { encodeContent } from './capture';
import { TURN_DEAD_MS } from './turns';

export const DEFAULT_MAX_TURNS = 20;
export const DEFAULT_MAX_MB = 200;

type Log = (message: string) => void;

/** The turn that history is written for. */
export interface Turn {
  turnId: string;
  sessionId: string;
  startedAt: number;
  prompt: string;
}

/** Undefined when no turn of the session is recorded: then there is nothing to file a copy under. */
export function turnOf(sessionId: string | undefined, entry: TurnEntry | undefined): Turn | undefined {
  if (!sessionId || !entry || !(entry.startedAt > 0)) return undefined;
  return { turnId: turnIdOf(entry.startedAt, sessionId), sessionId, startedAt: entry.startedAt, prompt: entry.prompt ?? '' };
}

/** The folder's limits from config.json; missing or invalid means the default. maxTurns 0: history is off. */
export async function historyLimits(storageDir: string): Promise<{ maxTurns: number; maxBytes: number }> {
  let cfg: { historyMaxTurns?: unknown; historyMaxMB?: unknown } | null = null;
  try {
    cfg = JSON.parse(await fsp.readFile(path.join(storageDir, 'config.json'), 'utf8'));
  } catch {
    // missing or unreadable
  }
  const num = (v: unknown, min: number, max: number, dflt: number) => (typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? v : dflt);
  return {
    maxTurns: Math.floor(num(cfg?.historyMaxTurns, 0, 200, DEFAULT_MAX_TURNS)),
    maxBytes: num(cfg?.historyMaxMB, 10, 5000, DEFAULT_MAX_MB) * 1024 * 1024,
  };
}

const errCode = (e: unknown): string | undefined => (e as NodeJS.ErrnoException | undefined)?.code;
const message = (e: unknown): string => (e as Error)?.message ?? String(e);
const tmpName = (file: string): string => `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;

/** Create `target` with `data`, never replacing what is there, and without a reader seeing half of it. */
async function createExclusive(target: string, data: string): Promise<'created' | 'exists'> {
  const tmp = tmpName(target);
  try {
    await fsp.writeFile(tmp, data);
    try {
      await fsp.link(tmp, target);
      return 'created';
    } catch (e) {
      if (errCode(e) === 'EEXIST') return 'exists';
      if (errCode(e) === 'ENOENT') throw e;
      // No hard links on this disk. Exclusive creation matters more than never being seen half written.
      let handle;
      try {
        handle = await fsp.open(target, 'wx');
      } catch (open) {
        if (errCode(open) === 'EEXIST') return 'exists';
        throw open;
      }
      try {
        await handle.writeFile(data);
      } catch (write) {
        await handle.close();
        await fsp.rm(target, { force: true });
        throw write;
      }
      await handle.close();
      return 'created';
    }
  } finally {
    await fsp.rm(tmp, { force: true }).catch(() => {});
  }
}

/** Replace a file that exists. Its folder is not created: what was deleted meanwhile stays deleted. */
async function replaceFile(target: string, data: string): Promise<void> {
  const tmp = tmpName(target);
  try {
    await retryTransient(() => fsp.writeFile(tmp, data));
    await retryTransient(() => fsp.rename(tmp, target));
  } finally {
    await fsp.rm(tmp, { force: true }).catch(() => {});
  }
}

/** The storage folder can be deleted (Clean Up, Disable, a trim) between the mkdir and the write: start over. */
async function inFolder<T>(folder: string, fn: () => Promise<T>): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      await fsp.mkdir(folder, { recursive: true });
      return await fn();
    } catch (e) {
      if (errCode(e) !== 'ENOENT' || i >= 3) throw e;
    }
  }
}

/** Create turn.json (and project.json) when they are not there yet. */
async function ensureRecord(dir: string, projectDir: string, turn: Turn, incomplete: boolean): Promise<'created' | 'exists'> {
  const record: TurnRecord = {
    version: 1,
    turnId: turn.turnId,
    kind: 'turn',
    sessionId: turn.sessionId,
    startedAt: turn.startedAt,
    prompt: turn.prompt,
    ...(incomplete ? { incomplete: true } : {}),
  };
  const file = turnPath(dir, turn.turnId);
  if (await fsp.access(file).then(() => true, () => false)) return 'exists';
  return inFolder(path.dirname(file), async () => {
    await createExclusive(path.join(dir, 'project.json'), JSON.stringify({ projectDir }));
    return createExclusive(file, JSON.stringify(record));
  });
}

async function readRecord(dir: string, turnId: string): Promise<TurnRecord | undefined> {
  try {
    return parseTurnRecord(await retryTransient(() => fsp.readFile(turnPath(dir, turnId), 'utf8')), turnId);
  } catch {
    return undefined;
  }
}

/** Some changes of this turn may not be saved. Creates the entry, so that a turn whose changes were all missed still says so. */
export async function markIncomplete(dir: string, projectDir: string, turn: Turn, log: Log = () => {}): Promise<void> {
  try {
    if ((await ensureRecord(dir, projectDir, turn, true)) === 'created') return;
    const record = await readRecord(dir, turn.turnId);
    if (record && !record.incomplete) await replaceFile(turnPath(dir, turn.turnId), JSON.stringify({ ...record, incomplete: true }));
  } catch (e) {
    log(`history: cannot mark the turn incomplete: ${message(e)}`);
  }
}

const exists = (file: string): Promise<boolean> => fsp.access(file).then(() => true, () => false);

async function failed(dir: string, projectDir: string, turn: Turn, relPath: string, e: unknown, log: Log): Promise<void> {
  log(`history: cannot save ${relPath}: ${message(e)}`);
  // An empty copy reads as damaged, so Restore leaves the file alone instead of taking a later state for the earlier one.
  await createExclusive(copyPath(dir, turn.turnId, relPath), '').catch(() => {});
  await markIncomplete(dir, projectDir, turn, log);
}

function copyRecord(relPath: string, buf: Buffer | undefined, sessionId: string, contentAt: number | undefined, mode: number | undefined): BaselineRecord {
  return {
    version: 1,
    relPath,
    ...encodeContent(buf),
    capturedAt: new Date().toISOString(),
    sessionId,
    ...(contentAt !== undefined ? { contentAt } : {}),
    ...(mode !== undefined && buf !== undefined ? { mode } : {}),
  };
}

/** The pending copy, when this turn of this session made it: then it holds the file as it was before the turn. */
async function pendingOfTurn(dir: string, turn: Turn, relPath: string): Promise<string | undefined> {
  const file = baselinePath(dir, relPath);
  try {
    const rec: unknown = JSON.parse(await fsp.readFile(file, 'utf8'));
    if (!isBaselineRecord(rec) || rec.sessionId !== turn.sessionId) return undefined;
    return Date.parse(rec.capturedAt) >= turn.startedAt && contentTime(rec) >= turn.startedAt ? file : undefined;
  } catch {
    return undefined;
  }
}

/**
 * An edit is about to happen: save the file as it is now, unless the turn has a copy of it already. A link gets no copy,
 * because writing it back would write into the file it points to.
 */
export async function copyBeforeEdit(dir: string, projectDir: string, turn: Turn, relPath: string, log: Log = () => {}): Promise<void> {
  try {
    const target = copyPath(dir, turn.turnId, relPath);
    if (await exists(target)) return;
    const abs = path.join(projectDir, ...relPath.split('/'));
    const st = await fsp.lstat(abs).catch((e) => {
      if (errCode(e) === 'ENOENT') return undefined;
      throw e;
    });
    if (st?.isSymbolicLink()) return await markIncomplete(dir, projectDir, turn, log);
    if (st && !st.isFile()) return;
    await ensureRecord(dir, projectDir, turn, false);
    await inFolder(path.dirname(target), async () => {
      const pending = await pendingOfTurn(dir, turn, relPath);
      if (pending) {
        try {
          await fsp.link(pending, target);
          return;
        } catch (e) {
          if (errCode(e) === 'EEXIST') return;
          // no hard links here: write a copy of the content instead
          const rec: unknown = JSON.parse(await fsp.readFile(pending, 'utf8'));
          await createExclusive(target, JSON.stringify(rec));
          return;
        }
      }
      const buf = st ? await fsp.readFile(abs) : undefined;
      const mode = st && process.platform !== 'win32' ? st.mode & 0o777 : undefined;
      await createExclusive(target, JSON.stringify(copyRecord(relPath, buf, turn.sessionId, undefined, mode)));
    });
  } catch (e) {
    await failed(dir, projectDir, turn, relPath, e, log);
  }
}

/** Where the diff of a shell call writes the history of one session's turn in one folder. */
export interface HistorySink {
  has(relPath: string): Promise<boolean>;
  /** `buf`: the content at the start of the call; undefined: the file did not exist. `pending`: a pending copy just made with the same content. */
  save(relPath: string, buf: Buffer | undefined, o: { contentAt?: number; mode?: number; pending?: string }): Promise<void>;
  /** The copy of this turn, when it may have been saved after `at`: an edit while the call's window was open. */
  savedAfter(relPath: string, at: number): Promise<BaselineRecord | undefined>;
  missed(): Promise<void>;
}

export function historySink(dir: string, projectDir: string, turn: Turn, log: Log = () => {}): HistorySink {
  const target = (relPath: string) => copyPath(dir, turn.turnId, relPath);
  return {
    has: (relPath) => exists(target(relPath)),
    async save(relPath, buf, o) {
      try {
        // A window that began before the turn is not this turn's: its content says nothing about the turn's start.
        if (o.contentAt !== undefined && o.contentAt < turn.startedAt) return await markIncomplete(dir, projectDir, turn, log);
        const file = target(relPath);
        if (await exists(file)) return;
        await ensureRecord(dir, projectDir, turn, false);
        await inFolder(path.dirname(file), async () => {
          if (o.pending) {
            try {
              await fsp.link(o.pending, file);
              return;
            } catch (e) {
              if (errCode(e) === 'EEXIST') return;
            }
          }
          await createExclusive(file, JSON.stringify(copyRecord(relPath, buf, turn.sessionId, o.contentAt, o.mode)));
        });
      } catch (e) {
        await failed(dir, projectDir, turn, relPath, e, log);
      }
    },
    async savedAfter(relPath, at) {
      try {
        if ((await fsp.stat(target(relPath))).mtimeMs <= at) return undefined;
        const rec = await readCopyFile(target(relPath));
        return typeof rec === 'string' || contentTime(rec) <= at ? undefined : rec;
      } catch {
        return undefined;
      }
    },
    missed: () => markIncomplete(dir, projectDir, turn, log),
  };
}

/** The folders under the storage root that have an entry for this turn: every folder the turn changed. */
export async function foldersWithTurn(root: string, turnId: string): Promise<string[]> {
  const names = await fsp.readdir(root).catch(() => [] as string[]);
  const out: string[] = [];
  for (const name of names) {
    const dir = path.join(root, name);
    if (await exists(turnDir(dir, turnId))) out.push(dir);
  }
  return out;
}

/** The project folder of a storage dir, from the files in it. */
export async function projectOf(dir: string): Promise<string | undefined> {
  for (const name of ['project.json', 'root.json']) {
    try {
      const p: unknown = JSON.parse(await fsp.readFile(path.join(dir, name), 'utf8'))?.projectDir;
      if (typeof p === 'string' && p && path.resolve(storageDirFor(p, { CLAUDE_REVIEW_HOME: path.dirname(dir) })) === path.resolve(dir)) return p;
    } catch {
      // missing or damaged
    }
  }
  return undefined;
}

/** sha256 of the file now; null: there is none; undefined: not known (a link, a folder, or it cannot be read). */
async function currentHash(projectDir: string, relPath: string): Promise<string | null | undefined> {
  const abs = path.resolve(projectDir, relPath);
  if (toRelPath(projectDir, abs) === undefined) return undefined;
  try {
    if (!(await fsp.lstat(abs)).isFile()) return undefined;
    return sha256(await fsp.readFile(abs));
  } catch (e) {
    return errCode(e) === 'ENOENT' ? null : undefined;
  }
}

/** Size of one copy folder; undefined when out of time. */
async function sizeOf(folder: string, deadline: number): Promise<number | undefined> {
  let bytes = 0;
  for (const name of await fsp.readdir(folder).catch(() => [] as string[])) {
    if (Date.now() > deadline) return undefined;
    if (name.endsWith('.json')) bytes += await fsp.stat(path.join(folder, name)).then((s) => s.size, () => 0);
  }
  return bytes;
}

/**
 * The turn is over: note when and how. With `files`, also each file's hash before and after. A file that is not reached
 * by `deadline` is left out, so that Restore treats it as unknown; so is a hash from an earlier end of the same turn.
 * Call under the folder's lock.
 */
export async function endTurnHistory(
  dir: string,
  projectDir: string | undefined,
  turnId: string,
  o: { how: 'finished' | 'interrupted'; files: boolean; deadline: number; log?: Log },
): Promise<void> {
  try {
    const record = await readRecord(dir, turnId);
    if (!record) return; // no entry, or a damaged one: its copies count as incomplete
    const files: NonNullable<TurnRecord['files']> = {};
    let bytes: number | undefined;
    if (o.files && projectDir) {
      const folder = path.join(turnDir(dir, turnId), 'files');
      for (const name of await fsp.readdir(folder).catch(() => [] as string[])) {
        if (Date.now() > o.deadline) break;
        if (!name.endsWith('.json')) continue;
        const rec = await readCopyFile(path.join(folder, name));
        if (typeof rec === 'string') continue;
        const after = await currentHash(projectDir, rec.relPath);
        files[rec.relPath] = { before: recordHash(rec), ...(after !== undefined ? { after } : {}) };
      }
      bytes = await sizeOf(folder, o.deadline);
    }
    // Read again: the turn may have been marked incomplete while the files were read.
    const latest = (await readRecord(dir, turnId)) ?? record;
    const { files: _files, bytes: _bytes, ...rest } = latest;
    await replaceFile(turnPath(dir, turnId), JSON.stringify({ ...rest, endedAt: Date.now(), how: o.how, ...(o.files ? { files } : {}), ...(bytes !== undefined ? { bytes } : {}) }));
  } catch (e) {
    o.log?.(`history: cannot write the end of the turn: ${message(e)}`);
  }
}

const TRASH = '.del-';

/** Renamed first: a half-deleted entry must never be listed, or a later copy would stand in for a deleted one. */
async function removeEntry(dir: string, turnId: string): Promise<void> {
  const trash = path.join(historyDir(dir), `${TRASH}${turnId}-${crypto.randomBytes(4).toString('hex')}`);
  await retryTransient(() => fsp.rename(turnDir(dir, turnId), trash));
  await fsp.rm(trash, { recursive: true, force: true }).catch(() => {});
}

async function entryBytes(dir: string, t: StoredTurn): Promise<number> {
  if (typeof t.record.bytes === 'number' && Number.isFinite(t.record.bytes)) return t.record.bytes;
  const base = turnDir(dir, t.record.turnId);
  return ((await sizeOf(path.join(base, 'files'), Infinity)) ?? 0) + ((await sizeOf(path.join(base, 'pending'), Infinity)) ?? 0);
}

/** Something was saved in this entry lately, so a turn without an end may still be at work. */
async function active(dir: string, turnId: string): Promise<boolean> {
  const base = turnDir(dir, turnId);
  for (const p of [base, path.join(base, 'files'), turnPath(dir, turnId)]) {
    const at = await fsp.stat(p).then((s) => s.mtimeMs, () => 0);
    if (Date.now() - at < TURN_DEAD_MS) return true;
  }
  return false;
}

/**
 * Delete the oldest entries until both limits hold. Only ever from the old end: Restore to a turn needs every entry
 * after it, so nothing newer than an entry that has to stay is deleted. The newest finished entry stays, and so does a
 * turn that is running. maxTurns 0 deletes the whole history. Call under the folder's lock.
 */
export async function trimHistory(
  dir: string,
  o: { maxTurns: number; maxBytes: number; running: Set<string>; deadline?: number; log?: Log },
): Promise<void> {
  try {
    if (o.maxTurns <= 0) {
      await fsp.rm(historyDir(dir), { recursive: true, force: true });
      return;
    }
    for (const name of await fsp.readdir(historyDir(dir)).catch(() => [] as string[])) {
      if (name.startsWith(TRASH)) await fsp.rm(path.join(historyDir(dir), name), { recursive: true, force: true }).catch(() => {});
    }
    const turns = await listTurns(dir);
    const sizes: number[] = [];
    for (const t of turns) sizes.push(await entryBytes(dir, t));
    let count = turns.length;
    let bytes = sizes.reduce((a, b) => a + b, 0);
    const finished = (t: StoredTurn) => t.record.endedAt !== undefined || t.record.kind === 'restore';
    let newestFinished = -1;
    turns.forEach((t, i) => finished(t) && (newestFinished = i));
    let reach = 0; // latest end of a deleted turn
    let i = 0;
    for (; i < turns.length && (count > o.maxTurns || bytes > o.maxBytes); i++) {
      const t = turns[i];
      const id = t.record.turnId;
      if (i === newestFinished || o.running.has(id)) break;
      if (!finished(t) && (await active(dir, id))) break;
      if (o.deadline !== undefined && Date.now() > o.deadline) break;
      await removeEntry(dir, id);
      count--;
      bytes -= sizes[i];
      reach = Math.max(reach, t.record.endedAt ?? 0);
    }
    // A turn that began while a deleted one still ran can no longer be restored exactly.
    for (const t of turns.slice(i)) {
      if (t.record.startedAt >= reach || t.record.incomplete) continue;
      const record = await readRecord(dir, t.record.turnId);
      if (record) await replaceFile(turnPath(dir, record.turnId), JSON.stringify({ ...record, incomplete: true }));
    }
  } catch (e) {
    o.log?.(`history: trim failed: ${message(e)}`);
  }
}
