export interface BaselineRecord {
  version: 1;
  relPath: string;
  existed: boolean;
  isBinary: boolean;
  encoding: 'utf8' | 'base64';
  content: string;
  capturedAt: string;
  /** `session_id` of the Claude session that made the change; absent in 0.4.x copies. */
  sessionId?: string;
  /** Epoch ms of the state `content` shows; absent: `capturedAt`. A shell call's copy shows the state at the start of the call. */
  contentAt?: number;
  /** POSIX permission bits (0o777); only on Linux and macOS, and only when the file existed. */
  mode?: number;
}

/**
 * `history/<turnId>/turn.json`: one prompt, or one restore, that touched files of this folder. The copies next to it
 * hold each file as it was before that (src/shared/history.ts has the paths).
 */
export interface TurnRecord {
  version: 1;
  turnId: string;
  kind: 'turn' | 'restore';
  /** Absent for a restore. */
  sessionId?: string;
  startedAt: number;
  /** Absent: still running, or the end was never reported. */
  endedAt?: number;
  how?: 'finished' | 'interrupted';
  /** Cut to 500 characters. For a restore: the prompt it went back to. */
  prompt: string;
  /** Some changes of this turn may not have been saved. */
  incomplete?: boolean;
  /**
   * Written at the end, by relPath: sha256 of the file before and after; null: it did not exist. No `after`, or no entry
   * for a copy: unknown.
   */
  files?: Record<string, { before: string | null; after?: string | null }>;
  /** Size of `files/` and `pending/` in bytes, written at the end. */
  bytes?: number;
}

/** One open shell/MCP call: the work-tree snapshots taken just before it (PreToolUse), closed at PostToolUse or Stop. */
export interface CallWindow {
  /** Pre-call tree of the opened folder (nested repos excluded). */
  tree?: string;
  /** Nested repo path -> pre-call tree sha. */
  nested: Record<string, string>;
  /** Every nested repo path found by the pre-call scan. */
  repos: string[];
  /** The pre-call scan: how complete it was and when it ran. */
  scan: { truncated: boolean; at: number };
  startedAt: number;
  /** run_in_background call: PostToolUse leaves the window open; Stop closes it. */
  background: boolean;
  /** `session_id` of the session that opened the call; absent before 0.6.1. */
  sessionId?: string;
}

/** One session's latest turn in this folder. */
export interface TurnEntry {
  /** Epoch ms; 0 when the turn began under an older version. */
  startedAt: number;
  /** Last hook activity of this session, epoch ms (written at most once a minute). */
  seenAt: number;
  /** True from UserPromptSubmit until the turn ends (Stop, Interrupt, StopFailure, SessionEnd, Unlock). */
  open: boolean;
  /** Start of the oldest turn since this session's last normal Stop. Own copies captured at or after it stay pending. */
  unfinishedSince?: number;
  /**
   * True when the turn was closed by something else than this session's own hook: no sign of life for 30 minutes, Unlock,
   * or another session's Stop with an older Claude Code. Claude may still work in it, for example wait for a permission.
   */
  unreported?: boolean;
  /** Storage dirs of other folders this turn edited or snapshotted. */
  linked?: string[];
  /** The prompt that began the turn, cut to 500 characters. */
  prompt?: string;
}

export interface ReviewState {
  /** Any turn is open here, or another session locked this folder. The summary the extension and older versions read. */
  running: boolean;
  updatedAt: string;
  /** Latest turn of each session in this folder, by `session_id`; absent before 0.6.1. */
  turns?: Record<string, TurnEntry>;
  /** Epoch ms of the UserPromptSubmit that started this turn; kept by every later write of the turn (and Stop), unlike `updatedAt`. */
  turnStartedAt?: number;
  /**
   * The folder-wide summary of `turns[...].unfinishedSince`, for older versions, copies without an id and sessions
   * without an entry (epoch ms; 0 = that start is unknown). Auto-keep keeps nothing captured at or after it. Dropped
   * when nothing runs here any more.
   */
  unfinishedSince?: number;
  /** Shadow-git commit taken at UserPromptSubmit (Bash tracking). */
  snapshot?: string;
  /** Nested git repos under the folder, snapshotted as their own work trees: relative path (forward slashes) -> tree sha. */
  nestedSnapshots?: Record<string, string>;
  /** Every nested repo path found when the snapshot was taken (also those that failed); Stop reuses it instead of scanning again. */
  nestedRepos?: string[];
  /** How complete that scan was and when it ran; absent in a 0.3.1 state. */
  nestedScan?: { truncated: boolean; at: number };
  /**
   * Open call windows by tool_use_id (per-call snapshots; replaces the turn snapshot above for new turns). Can outlive
   * `running` when another session's call may still run (older Claude Code).
   */
  calls?: Record<string, CallWindow>;
  /**
   * Every folder in `turns[...].linked`, for 0.6.0: other folders' storage dirs, locked while running, unlocked at Stop. An
   * entry no turn names comes from 0.6.0 or from a call without a session id.
   */
  linked?: string[];
  /**
   * Set at Stop on the session folder: the other folders' storage dirs that turn linked, and the turn's span (epoch ms).
   * The next UserPromptSubmit auto-keeps the baselines captured there in that span, then drops this. Kept by unlocks.
   */
  prevTurn?: { linked: string[]; startedAt: number; endedAt: number; starts?: Record<string, number> };
  /**
   * Set when a turn did not end normally (Interrupt, StopFailure, or at the next UserPromptSubmit): the other folders it
   * linked and when it began. Those folders are only unlocked then; the next Stop moves them into `prevTurn` (`starts`)
   * so the prompt after a normal Stop keeps their changes. Kept by unlocks.
   */
  carry?: { linked: string[]; startedAt: number };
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

/** `binary`: real binary content (grouped away in the views); `undecodable`: no text diff, but not binary (e.g. an encoding switch). */
export type FileKind = 'text' | 'binary' | 'undecodable';

export interface PendingFile {
  relPath: string;
  absPath: string;
  status: FileStatus;
  isBinary: boolean;
  kind: FileKind;
  hunks: Hunk[];
}

/** A file the user saved in the editor while Claude's shell call was running (relPath: forward slashes, relative to the folder). */
export interface UserSave {
  relPath: string;
  at: number;
}

/** Why the hook may have missed shell changes; shown to the user by the extension. */
export type NoticeKind = 'fill-incomplete' | 'snapshot-timeout' | 'too-many-files' | 'git-missing' | 'scan-truncated' | 'fill-budget' | 'ignored-cap' | 'birthtime-unreliable';

/** One entry of <storageDir>/notices.json. `folder` is the opened folder's path, `at` epoch ms. */
export interface Notice {
  at: number;
  kind: NoticeKind;
  folder: string;
  message: string;
}
