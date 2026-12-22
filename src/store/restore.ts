// Goes back to the files as they were before a prompt, or before an earlier restore.
import type { CurrentFileIO } from './io';

export interface RestoreFile {
  relPath: string;
  action: 'write' | 'remove';
  /** Changed since Claude's last turn on it, by the user or by Undo, or that is not known. */
  edited: boolean;
}

export interface RestorePlan {
  turnId: string;
  files: RestoreFile[];
  /** Files that already are as they were before the prompt. */
  same: number;
  /** Files that are left alone. `relPath` is absent when only a damaged copy names the file. */
  blocked: { relPath?: string; reason: 'other-chat' | 'unreadable' }[];
  /** Some changes since then may not have been saved. */
  incomplete: boolean;
  /** Prompts that are undone, and how many of them belong to another session than the chosen one. */
  turns: number;
  otherChats: number;
}

export interface RestoreResult {
  /** The history entry that undoes this restore; absent when nothing was changed. */
  restoreTurnId?: string;
  restored: string[];
  skipped: { relPath: string; reason: 'edited' | 'changed-meanwhile' | 'running' | 'failed'; message?: string }[];
}

export async function planRestore(_o: { projectDir: string; storageDir: string; turnId: string; io: CurrentFileIO }): Promise<RestorePlan> {
  throw new Error('Restore is not built yet');
}

export async function applyRestore(
  _plan: RestorePlan,
  _o: { projectDir: string; storageDir: string; skipEdited: boolean; io: CurrentFileIO; log?: (message: string) => void },
): Promise<RestoreResult> {
  throw new Error('Restore is not built yet');
}
