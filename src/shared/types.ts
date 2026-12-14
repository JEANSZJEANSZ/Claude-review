export interface BaselineRecord {
  version: 1;
  relPath: string;
  existed: boolean;
  isBinary: boolean;
  encoding: 'utf8' | 'base64';
  content: string;
  capturedAt: string;
}

export interface ReviewState {
  running: boolean;
  updatedAt: string;
  /** Shadow-git commit taken at UserPromptSubmit (Bash tracking). */
  snapshot?: string;
  /** Nested git repos under the folder, snapshotted as their own work trees: relative path (forward slashes) -> tree sha. */
  nestedSnapshots?: Record<string, string>;
  /** Every nested repo path found when the snapshot was taken (also those that failed); Stop reuses it instead of scanning again. */
  nestedRepos?: string[];
  /** Storage dirs of other folders this session edited or snapshotted; locked while running, unlocked at Stop. */
  linked?: string[];
  /** Set on a folder locked by another session's routed edit or Bash snapshot: that session's storage dir. */
  lockedBy?: string;
}

export interface Hunk {
  id: string;
  baseStart: number;
  baseLines: string[];
  curStart: number;
  curLines: string[];
}

export type FileStatus = 'added' | 'modified' | 'deleted';

export interface PendingFile {
  relPath: string;
  absPath: string;
  status: FileStatus;
  isBinary: boolean;
  hunks: Hunk[];
}
