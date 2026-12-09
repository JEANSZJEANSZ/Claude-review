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
