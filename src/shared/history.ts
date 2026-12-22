// Where the history of a folder is stored, and how its names are made. Used by the hook, which writes it, and by the
// extension, which reads it (src/store/history.ts). The format is described in types.ts (TurnRecord).
//
//   <storage dir>/history/<turnId>/turn.json              TurnRecord
//   <storage dir>/history/<turnId>/files/<fileId>.json    BaselineRecord: the file before this turn (or restore) touched it
//   <storage dir>/history/<turnId>/pending/<fileId>.json  only for a restore: pending copies that it removed
//   <storage dir>/history/<turnId>/summary.json           { version: 1, text }
import path from 'node:path';
import { fileId } from './paths';
import { sha256 } from './record';
import type { BaselineRecord, TurnRecord } from './types';

export const PROMPT_MAX = 500;
const RESTORE = 'restore0';
const TURN_ID_RE = /^(\d{13})-([0-9a-f]{8}|restore0)$/;

const stamp = (at: number): string => String(Math.max(0, Math.trunc(at))).padStart(13, '0');

/** `<startedAt>-<session>`: sorts by time, and is the same in every folder the turn changes. */
export function turnIdOf(startedAt: number, sessionId: string | undefined): string {
  return `${stamp(startedAt)}-${sha256(sessionId ?? '').slice(0, 8)}`;
}

export function restoreIdOf(startedAt: number): string {
  return `${stamp(startedAt)}-${RESTORE}`;
}

export function isTurnId(name: string): boolean {
  return TURN_ID_RE.test(name);
}

export function historyDir(storageDir: string): string {
  return path.join(storageDir, 'history');
}

export function turnDir(storageDir: string, turnId: string): string {
  return path.join(historyDir(storageDir), turnId);
}

export function turnPath(storageDir: string, turnId: string): string {
  return path.join(turnDir(storageDir, turnId), 'turn.json');
}

/** The copy of a file as it was before the turn touched it. */
export function copyPath(storageDir: string, turnId: string, relPath: string): string {
  return path.join(turnDir(storageDir, turnId), 'files', `${fileId(relPath)}.json`);
}

/** The pending copy of a file that a restore removed from the review. */
export function removedPendingPath(storageDir: string, turnId: string, relPath: string): string {
  return path.join(turnDir(storageDir, turnId), 'pending', `${fileId(relPath)}.json`);
}

export function summaryPath(storageDir: string, turnId: string): string {
  return path.join(turnDir(storageDir, turnId), 'summary.json');
}

/** Epoch ms of the state a copy shows; NaN when it does not say. */
export function contentTime(rec: BaselineRecord): number {
  return typeof rec.contentAt === 'number' && Number.isFinite(rec.contentAt) ? rec.contentAt : Date.parse(rec.capturedAt);
}

/** One line of at most PROMPT_MAX characters, without what the editor adds (`<ide_selection>...</ide_selection>` and such). */
export function cutPrompt(text: string): string {
  const line = text
    .replace(/<(ide_[a-z_]+)>[\s\S]*?<\/\1>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (line.length <= PROMPT_MAX) return line;
  const cut = line.slice(0, PROMPT_MAX);
  return /[\ud800-\udbff]$/.test(cut) ? cut.slice(0, -1) : cut; // not half an emoji
}

/** What is known about a turn whose turn.json is missing or damaged. Its copies are still good. */
export function bareTurnRecord(turnId: string): TurnRecord {
  return { version: 1, turnId, kind: turnId.endsWith(RESTORE) ? 'restore' : 'turn', startedAt: Number(turnId.slice(0, 13)), prompt: '', incomplete: true };
}

/** The content of a turn.json; undefined when it is damaged or belongs to another turn. */
export function parseTurnRecord(text: string, turnId: string): TurnRecord | undefined {
  let r: Partial<TurnRecord> | null;
  try {
    r = JSON.parse(text) as Partial<TurnRecord> | null;
  } catch {
    return undefined;
  }
  if (!r || typeof r !== 'object' || r.version !== 1 || r.turnId !== turnId || typeof r.startedAt !== 'number' || !Number.isFinite(r.startedAt)) return undefined;
  if (r.kind !== bareTurnRecord(turnId).kind) return undefined;
  const files = r.files && typeof r.files === 'object' && !Array.isArray(r.files) ? r.files : undefined;
  return { ...(r as TurnRecord), prompt: typeof r.prompt === 'string' ? r.prompt : '', files };
}
