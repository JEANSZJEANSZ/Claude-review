import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Notice, NoticeKind } from '../shared/types';

/** Newest notices kept in notices.json; older ones are dropped. */
export const NOTICES_CAP = 50;

const KINDS: ReadonlySet<string> = new Set<NoticeKind>(['fill-incomplete', 'snapshot-timeout', 'too-many-files', 'git-missing', 'scan-truncated', 'fill-budget', 'ignored-cap', 'birthtime-unreliable']);

export function noticesPath(storageDir: string): string {
  return path.join(storageDir, 'notices.json');
}

/** Notices written by the hook. Missing, unreadable or malformed means none. Never throws. */
export function readNotices(storageDir: string): Notice[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(noticesPath(storageDir), 'utf8'));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: Notice[] = [];
  for (const item of parsed as unknown[]) {
    const n = item as Partial<Notice> | null;
    if (n && typeof n.at === 'number' && Number.isFinite(n.at) && typeof n.kind === 'string' && KINDS.has(n.kind) && typeof n.folder === 'string' && typeof n.message === 'string') {
      out.push({ at: n.at, kind: n.kind, folder: n.folder, message: n.message });
    }
  }
  return out;
}

/** Windows briefly locks a file a scanner/reader has open: renaming over it then fails with EPERM/EBUSY/EACCES. Retry a few times. */
export function renameRetry(from: string, to: string): void {
  for (let i = 1; ; i++) {
    try {
      return fs.renameSync(from, to);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (i >= 8 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * i);
    }
  }
}

/** True when the newest notice has this kind and message and is under `withinMs` old: a repeat is not worth another entry. */
export function isRecentDuplicate(storageDir: string, kind: NoticeKind, message: string, now: number = Date.now(), withinMs = 60_000): boolean {
  const last = readNotices(storageDir).at(-1);
  return !!last && last.kind === kind && last.message === message && now - last.at >= 0 && now - last.at < withinMs;
}

/** Hook side: append a notice (newest last, newest NOTICES_CAP kept) through a temp file and rename. Throws on I/O errors (callers log). */
export function appendNotice(storageDir: string, notice: { kind: NoticeKind; folder: string; message: string }, at: number = Date.now()): void {
  const next = [...readNotices(storageDir), { at, kind: notice.kind, folder: notice.folder, message: notice.message }];
  const kept = next.length > NOTICES_CAP ? next.slice(next.length - NOTICES_CAP) : next;
  fs.mkdirSync(storageDir, { recursive: true });
  const file = noticesPath(storageDir);
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(kept));
    renameRetry(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}
