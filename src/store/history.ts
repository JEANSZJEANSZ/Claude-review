// Reads what the hook and Restore saved per prompt (format: src/shared/history.ts). Writes nothing.
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { bareTurnRecord, contentTime, copyPath, historyDir, isTurnId, parseTurnRecord, summaryPath, turnDir, turnPath } from '../shared/history';
import { fileId } from '../shared/paths';
import { isBaselineRecord, isNewerRecord } from '../shared/record';
import { retryTransient } from '../shared/retry';
import type { BaselineRecord, FileStatus, TurnRecord } from '../shared/types';

export interface HistoryFile {
  relPath: string;
  status: FileStatus;
}

/** One prompt or restore, as the views show it. */
export interface HistoryEntry {
  record: TurnRecord;
  /** The files it changed, by relPath. A file that was the same afterwards is left out. */
  files: HistoryFile[];
  /** Copies that could not be read; only those that had to be read are counted. */
  unreadable: number;
  summary?: string;
}

/** One history folder as stored. */
export interface StoredTurn {
  record: TurnRecord;
  /** File ids (`fileId(relPath)`) of the copies in `files/`, readable or not. */
  copies: string[];
  /** File ids of the copies in `pending/`. */
  pending: string[];
}

export interface HistorySize {
  turns: number;
  restores: number;
  bytes: number;
}

const errCode = (e: unknown): string | undefined => (e as NodeJS.ErrnoException | undefined)?.code;

/** Undefined when the file or folder is not there. */
async function unlessMissing<T>(p: Promise<T>): Promise<T | undefined> {
  try {
    return await p;
  } catch (e) {
    if (errCode(e) === 'ENOENT') return undefined;
    throw e;
  }
}

const readText = (file: string): Promise<string | undefined> => unlessMissing(retryTransient(() => fsp.readFile(file, 'utf8')));

async function idsIn(dir: string): Promise<string[]> {
  const names = (await unlessMissing(fsp.readdir(dir))) ?? [];
  return names.filter((n) => n.endsWith('.json')).map((n) => n.slice(0, -'.json'.length));
}

/** False for a file that is missing or cannot be read or parsed: nothing says that a newer version made it. */
async function isNewerFile(file: string): Promise<boolean> {
  try {
    return isNewerRecord(JSON.parse((await readText(file)) ?? 'null'));
  } catch {
    return false;
  }
}

/** Whether a newer version saved a prompt or restore of this folder. */
export async function hasNewerHistory(storageDir: string): Promise<boolean> {
  const names = await fsp.readdir(historyDir(storageDir)).catch(() => [] as string[]);
  for (const turnId of names.filter(isTurnId)) if (await isNewerFile(turnPath(storageDir, turnId))) return true;
  return false;
}

/** Whether a newer version saved anything here, pending or history. Such a folder must not be deleted. */
export async function holdsNewerData(storageDir: string): Promise<boolean> {
  const dir = path.join(storageDir, 'baselines');
  const names = await fsp.readdir(dir).catch(() => [] as string[]);
  for (const name of names) if (name.endsWith('.json') && (await isNewerFile(path.join(dir, name)))) return true;
  return hasNewerHistory(storageDir);
}

/**
 * Every stored prompt and restore, oldest first. A turn whose turn.json is missing or damaged is still listed, with
 * `incomplete`: its copies are good. A restore without one is left out: it was stopped while it saved, and changed nothing.
 * An entry of a newer version is left out too: it is not damaged, and whoever deletes old entries must not reach it.
 * Throws when the history folder is there but cannot be listed: that never means "no history".
 */
export async function listTurns(storageDir: string): Promise<StoredTurn[]> {
  const names = ((await unlessMissing(fsp.readdir(historyDir(storageDir)))) ?? []).filter(isTurnId).sort();
  const out: StoredTurn[] = [];
  for (const turnId of names) {
    const dir = turnDir(storageDir, turnId);
    const text = await readText(turnPath(storageDir, turnId)).catch(() => '');
    const parsed = text === undefined ? undefined : parseTurnRecord(text, turnId);
    if (!parsed && text && (await isNewerFile(turnPath(storageDir, turnId)))) continue;
    const record = parsed ?? bareTurnRecord(turnId);
    if (record.kind === 'restore' && text === undefined) continue;
    const copies = await idsIn(path.join(dir, 'files'));
    if (!parsed && copies.length === 0) continue; // being made or being deleted
    out.push({ record, copies, pending: record.kind === 'restore' ? await idsIn(path.join(dir, 'pending')) : [] });
  }
  return out;
}

/** One copy file. `unreadable`: damaged, being written, another file's copy, or without a usable time. */
export async function readCopyFile(file: string): Promise<BaselineRecord | 'missing' | 'unreadable'> {
  try {
    const text = await readText(file);
    if (text === undefined) return 'missing';
    const rec: unknown = JSON.parse(text);
    if (!isBaselineRecord(rec) || path.basename(file) !== `${fileId(rec.relPath)}.json` || !Number.isFinite(contentTime(rec))) return 'unreadable';
    return rec;
  } catch {
    return 'unreadable';
  }
}

/** The file as it was before the turn touched it; undefined when there is no readable copy. */
export async function readCopy(storageDir: string, turnId: string, relPath: string): Promise<BaselineRecord | undefined> {
  const rec = await readCopyFile(copyPath(storageDir, turnId, relPath));
  return typeof rec === 'string' ? undefined : rec;
}

/** A copy of the same file that a prompt or restore made later. */
export interface LaterCopy {
  turnId: string;
  rec: BaselineRecord;
}

/**
 * What the file looked like after the turn: the copy made next, by any prompt or restore, or 'current' when nothing
 * touched it since. Undefined when that is not known (no copy in this turn, or a damaged one that may be the next).
 * `turns`: the list from `listTurns`, for a caller that asks about many files; read here when absent.
 */
export async function findAfter(storageDir: string, turnId: string, relPath: string, turns?: StoredTurn[]): Promise<LaterCopy | 'current' | undefined> {
  const own = await readCopy(storageDir, turnId, relPath);
  if (!own) return undefined;
  // A copy is never older than its turn: a clock that was set back during a turn says otherwise.
  const from = Math.max(contentTime(own), Number(turnId.slice(0, 13)));
  const id = fileId(relPath);
  let next: (LaterCopy & { at: number }) | undefined;
  const damaged: number[] = []; // start of the turns with a damaged copy: it is not older than that
  for (const { record, copies } of turns ?? (await listTurns(storageDir))) {
    if (record.turnId === turnId || !copies.includes(id)) continue;
    const rec = await readCopyFile(copyPath(storageDir, record.turnId, relPath));
    if (rec === 'missing') continue;
    if (rec === 'unreadable') {
      damaged.push(record.startedAt);
      continue;
    }
    const at = Math.max(contentTime(rec), record.startedAt);
    if (at < from || (at === from && record.turnId < turnId)) continue;
    if (!next || at < next.at || (at === next.at && record.turnId < next.turnId)) next = { rec, at, turnId: record.turnId };
  }
  if (damaged.some((startedAt) => !next || startedAt <= next.at)) return undefined;
  return next ? { turnId: next.turnId, rec: next.rec } : 'current';
}

/** `findAfter` without the name of the turn that holds the copy. */
export async function readAfter(storageDir: string, turnId: string, relPath: string): Promise<BaselineRecord | 'current' | undefined> {
  const found = await findAfter(storageDir, turnId, relPath);
  return typeof found === 'object' ? found.rec : found;
}

async function readSummary(storageDir: string, turnId: string): Promise<string | undefined> {
  try {
    const s = JSON.parse((await readText(summaryPath(storageDir, turnId))) ?? 'null') as { version?: unknown; text?: unknown } | null;
    return s?.version === 1 && typeof s.text === 'string' && s.text ? s.text : undefined;
  } catch {
    return undefined;
  }
}

/** The files a turn changed. Copies are read only when turn.json does not describe them: they can be large. */
async function changedFiles(storageDir: string, t: StoredTurn): Promise<{ files: HistoryFile[]; unreadable: number }> {
  const files: HistoryFile[] = [];
  const known = new Map(Object.entries(t.record.files ?? {}).map(([relPath, f]) => [fileId(relPath), { relPath, f }]));
  let unreadable = 0;
  for (const id of t.copies) {
    const k = known.get(id);
    if (k && k.f && k.f.before !== undefined) {
      const { before, after } = k.f;
      if (after === before) continue;
      files.push({ relPath: k.relPath, status: before === null ? 'added' : after === null ? 'deleted' : 'modified' });
      continue;
    }
    const rec = await readCopyFile(path.join(turnDir(storageDir, t.record.turnId), 'files', `${id}.json`));
    if (rec === 'missing') continue;
    if (rec === 'unreadable') unreadable++;
    else files.push({ relPath: rec.relPath, status: rec.existed ? 'modified' : 'added' });
  }
  files.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  return { files, unreadable };
}

/** For the views, newest first. Prompts that changed nothing are left out, unless changes may be missing. Throws like listTurns. */
export async function listHistory(storageDir: string): Promise<HistoryEntry[]> {
  const out: HistoryEntry[] = [];
  for (const t of (await listTurns(storageDir)).reverse()) {
    const { files, unreadable } = await changedFiles(storageDir, t);
    if (files.length === 0 && unreadable === 0 && !t.record.incomplete) continue;
    const summary = await readSummary(storageDir, t.record.turnId);
    out.push({ record: t.record, files, unreadable, ...(summary ? { summary } : {}) });
  }
  return out;
}

/** How much history a folder has. Throws like listTurns. */
export async function historySize(storageDir: string): Promise<HistorySize> {
  const size: HistorySize = { turns: 0, restores: 0, bytes: 0 };
  for (const t of await listTurns(storageDir)) {
    if (t.record.kind === 'restore') size.restores++;
    else size.turns++;
    if (typeof t.record.bytes === 'number' && Number.isFinite(t.record.bytes)) {
      size.bytes += t.record.bytes;
      continue;
    }
    const dir = turnDir(storageDir, t.record.turnId);
    const paths = [...t.copies.map((id) => path.join(dir, 'files', `${id}.json`)), ...t.pending.map((id) => path.join(dir, 'pending', `${id}.json`))];
    for (const p of paths) size.bytes += await fsp.stat(p).then((s) => s.size, () => 0);
  }
  return size;
}
