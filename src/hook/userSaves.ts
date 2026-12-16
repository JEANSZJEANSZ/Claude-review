import * as fs from 'node:fs';
import * as path from 'node:path';
import type { UserSave } from '../shared/types';
import { renameRetry } from './notices';

/** Newest saves kept in user-saves.json; older ones are dropped. */
export const USER_SAVES_CAP = 5000;

export function userSavesPath(storageDir: string): string {
  return path.join(storageDir, 'user-saves.json');
}

/** Saves recorded by the extension while Claude ran. Missing, unreadable or malformed means none. Never throws. */
export function readUserSaves(storageDir: string): UserSave[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(userSavesPath(storageDir), 'utf8'));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: UserSave[] = [];
  for (const item of parsed as unknown[]) {
    const s = item as Partial<UserSave> | null;
    if (s && typeof s.relPath === 'string' && s.relPath.length > 0 && typeof s.at === 'number' && Number.isFinite(s.at)) {
      out.push({ relPath: s.relPath, at: s.at });
    }
  }
  return out;
}

/** Removes user-saves.json; a missing file is fine. Throws on other I/O errors (callers log). */
export function clearUserSaves(storageDir: string): void {
  fs.rmSync(userSavesPath(storageDir), { force: true });
}

/**
 * Pure: the list after one more save, newest `cap` kept. Every save is recorded: the hook's window start time
 * (startedAt) decides which ones matter, and the UserPromptSubmit clear bounds the file.
 */
export function nextUserSaves(saves: UserSave[], relPath: string, at: number, cap = USER_SAVES_CAP): UserSave[] {
  const next = [...saves, { relPath, at }];
  return next.length > cap ? next.slice(next.length - cap) : next;
}

/** Extension side: append a save to the folder's user-saves.json through a temp file and rename. Throws on I/O errors (callers log). */
export function recordUserSave(storageDir: string, relPath: string, at: number): void {
  const next = nextUserSaves(readUserSaves(storageDir), relPath, at);
  fs.mkdirSync(storageDir, { recursive: true });
  const file = userSavesPath(storageDir);
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(next));
    renameRetry(tmp, file); // a scanner holding the file open must not lose the save (it would count as Claude's)
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

/**
 * Shadow skip filter for one window: paths saved in the editor at or after `since` get no baseline. Matching is
 * case-insensitive on win32 (the editor URI case can differ from git's on-disk case). Each skipped path is logged once.
 */
export function editorSaveSkip(saves: UserSave[], since: number, log: (message: string) => void, platform: NodeJS.Platform = process.platform): (relPath: string) => boolean {
  const norm = (p: string) => (platform === 'win32' ? p.toLowerCase() : p);
  const recent = new Set(saves.filter((s) => s.at >= since).map((s) => norm(s.relPath)));
  const logged = new Set<string>();
  return (relPath) => {
    const key = norm(relPath);
    if (!recent.has(key)) return false;
    if (!logged.has(key)) {
      logged.add(key);
      log(`skipped (saved in editor): ${relPath}`);
    }
    return true;
  };
}
