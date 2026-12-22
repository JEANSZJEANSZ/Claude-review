import { createHash } from 'node:crypto';
import { isTextBuffer } from '../core/text';

/**
 * Pure bookkeeping for the editor-side freshness check in vscodeIO.
 *
 * The store reads a file, computes new content from what it read, then writes. If the user
 * types into an open editor in between, writing would silently discard that edit. So `read`
 * records a stamp and `write` / `remove` compare the open document against it.
 */

export interface ReadStamp {
  /** TextDocument.version at read time; undefined when no document was open. */
  version: number | undefined;
  /** The text `read` returned (decoded); undefined for missing or binary files. */
  text: string | undefined;
  /**
   * Mark of the bytes `read` got from disk (null = file missing); undefined when the text came
   * from an unsaved editor buffer. Lets a clean reload be told apart from a user edit.
   */
  disk?: DiskMark | null;
  /** True once this stamp was re-based after a clean reload; it is re-based at most once. */
  retried?: boolean;
}

/** Identifies file content without keeping it: a large binary would otherwise stay in memory. */
export interface DiskMark {
  sha256: string;
  length: number;
}

export function diskMark(b: Buffer | null): DiskMark | null {
  return b && { sha256: createHash('sha256').update(b).digest('hex'), length: b.length };
}

/** The stamp of a read that got `bytes` from disk (undefined = file missing) while the document was at `version`. */
export function diskStamp(version: number | undefined, bytes: Buffer | undefined): ReadStamp {
  return {
    version,
    text: bytes && isTextBuffer(bytes) ? bytes.toString('utf8') : undefined,
    disk: diskMark(bytes ?? null),
  };
}

export interface DocSnapshot {
  version: number;
  isDirty: boolean;
  text: string;
}

const lf = (s: string) => s.replace(/\r\n/g, '\n');

/**
 * True when writing over `doc` would discard a change made after the stamped read.
 * - doc closed now: nothing in the editor to lose.
 * - no stamp (write without a forWrite read) while the doc is open: we cannot prove the
 *   write is based on what the editor shows, so refuse.
 * - doc open at read: any version change is a change.
 * - doc opened after the read: stale if it has unsaved edits or shows different text.
 *   EOLs are compared loosely because the document model normalizes mixed line endings.
 */
export function isStaleWrite(stamp: ReadStamp | undefined, doc: DocSnapshot | undefined): boolean {
  if (!doc) return false;
  if (!stamp) return true;
  if (stamp.version !== undefined) return doc.version !== stamp.version;
  if (doc.isDirty) return true;
  return stamp.text !== undefined && lf(doc.text) !== lf(stamp.text);
}

/** Document state relevant to a read: undefined = no open document. */
export type DocState = { version: number; isDirty: boolean } | undefined;

/**
 * Whether a disk read that awaited between `before` and `after` returned bytes matching the
 * editor state stamped with `before`. If the document was opened, closed, edited or dirtied
 * during the read, the bytes may not be what the stamp claims: re-read.
 */
export function readSettled(before: DocState, after: DocState): boolean {
  if (!before || !after) return !before && !after;
  return before.version === after.version && before.isDirty === after.isDirty;
}

/**
 * Whether a version change since the stamped read was only VS Code reloading a clean document
 * after the file changed on disk, so the operation may re-base its stamp and try once more.
 * Needs all of: a stamp from a disk read of an open document, not yet re-based; the document
 * clean and at the same version before and after re-reading the disk (so nothing was typed
 * during that read); and disk bytes identical to what the operation read. Anything else may be
 * a user edit or newer content, and the caller must refuse.
 */
export function canRestampAfterReload(
  stamp: ReadStamp | undefined,
  docBefore: DocState,
  diskNow: Buffer | null,
  docAfter: DocState,
): boolean {
  if (!stamp || stamp.retried || stamp.version === undefined || stamp.disk === undefined) return false;
  if (!docBefore || !docAfter) return false;
  if (docBefore.isDirty || docAfter.isDirty || docBefore.version !== docAfter.version) return false;
  if (stamp.disk === null || diskNow === null) return stamp.disk === diskNow;
  return stamp.disk.length === diskNow.length && stamp.disk.sha256 === diskMark(diskNow)!.sha256;
}

export type Eol ='\n' | '\r\n';

/** The single EOL used by `text`, 'none' when it has no line breaks, 'mixed' otherwise. */
export function eolOf(text: string): Eol | 'none' | 'mixed' {
  const crlf = (text.match(/\r\n/g) ?? []).length;
  const lfOnly = (text.match(/\n/g) ?? []).length - crlf;
  const lone = (text.match(/\r(?!\n)/g) ?? []).length;
  if (lone > 0) return 'mixed';
  if (crlf === 0 && lfOnly === 0) return 'none';
  if (crlf > 0 && lfOnly > 0) return 'mixed';
  return crlf > 0 ? '\r\n' : '\n';
}

/**
 * Whether `text` can be put into an open document with a WorkspaceEdit and saved without
 * changing its bytes: the document model would rewrite mixed EOLs or an EOL that differs from
 * the document's, and treats a leading BOM as encoding metadata rather than text.
 */
export function editPreservesBytes(text: string, docEol: Eol): boolean {
  if (text.startsWith('﻿')) return false;
  const eol = eolOf(text);
  return eol === 'none' || eol === docEol;
}
