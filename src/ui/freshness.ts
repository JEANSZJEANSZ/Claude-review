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
 * - no stamp (write without a read): nothing to compare against.
 * - doc open at read: any version change is a change.
 * - doc opened after the read: stale if it has unsaved edits or shows different text.
 *   EOLs are compared loosely because the document model normalizes mixed line endings.
 */
export function isStaleWrite(stamp: ReadStamp | undefined, doc: DocSnapshot | undefined): boolean {
  if (!doc || !stamp) return false;
  if (stamp.version !== undefined) return doc.version !== stamp.version;
  if (doc.isDirty) return true;
  return stamp.text !== undefined && lf(doc.text) !== lf(stamp.text);
}

export type Eol = '\n' | '\r\n';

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
