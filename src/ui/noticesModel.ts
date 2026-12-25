// Pure part of the missed-shell-change warning (kept free of `vscode` so unit tests can import it).
import { normalizeProjectDir } from '../shared/paths';
import { noLinks } from './noLinks';
import type { Notice } from '../shared/types';

export const MUTED_KEY = 'claudeReview.mutedNoticeFolders';

/** Notices of the current turn: newer than its start, oldest first. */
export function turnNotices(notices: readonly Notice[], turnStart: number): Notice[] {
  return notices.filter((n) => n.at >= turnStart);
}

/**
 * Pure: the notices to warn about now for one folder. Empty when none is newer than the turn start, when the folder was
 * muted (paths compared normalized), or when this folder already got its one warning this turn.
 */
export function noticesToShow(notices: readonly Notice[], opts: { turnStart: number; muted: readonly string[]; shownThisTurn: boolean; folder: string }): Notice[] {
  if (opts.shownThisTurn) return [];
  const folder = normalizeProjectDir(opts.folder);
  if (opts.muted.some((m) => normalizeProjectDir(m) === folder)) return [];
  return turnNotices(notices, opts.turnStart);
}

/** The warning text for one folder; several notices show the newest plus a count. */
export function warningText(folderName: string, fresh: readonly Notice[]): string {
  const last = fresh[fresh.length - 1];
  const msg = last.message.replace(/[.\s]+$/, '');
  const more = fresh.length > 1 ? ` (and ${fresh.length - 1} more)` : '';
  return noLinks(`Claude Reviewer may have missed shell changes in ${folderName}: ${msg}${more}.`);
}

export interface TurnTrack {
  /** Notices at or after this epoch-ms time belong to the current turn. */
  turnStart: number;
  /** The hook's `turnStartedAt` last seen; tells a new turn from the same one. */
  turnId?: number;
  running: boolean;
}

/**
 * Pure: follow a folder's turn. The hook's immutable `turnStartedAt` is the turn start and its change means a new turn.
 * A state without it (older hook) falls back to the not-running to running edge and `updatedAt`. A turn already over when
 * first seen (not running) is history: notices from it are never shown.
 */
export function nextTurn(prev: TurnTrack, cur: { running: boolean; turnStartedAt?: number; updatedAt: string }, now: number): { track: TurnTrack; newTurn: boolean } {
  if (cur.turnStartedAt !== undefined) {
    if (prev.turnId === undefined && !cur.running) return { track: { ...prev, turnId: cur.turnStartedAt, running: false }, newTurn: false };
    const newTurn = cur.turnStartedAt !== prev.turnId;
    return { track: { turnStart: newTurn ? cur.turnStartedAt : prev.turnStart, turnId: cur.turnStartedAt, running: cur.running }, newTurn };
  }
  const newTurn = cur.running && !prev.running;
  return { track: { ...prev, turnStart: newTurn ? Date.parse(cur.updatedAt) || now : prev.turnStart, running: cur.running }, newTurn };
}
