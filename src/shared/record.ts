import { createHash } from 'node:crypto';
import { decodeBaseline } from '../core/text';
import type { BaselineRecord } from './types';

export function isBaselineRecord(v: unknown): v is BaselineRecord {
  const r = v as Partial<BaselineRecord> | null;
  return (
    !!r &&
    typeof r === 'object' &&
    r.version === VERSION &&
    typeof r.relPath === 'string' &&
    r.relPath.length > 0 &&
    typeof r.existed === 'boolean' &&
    typeof r.isBinary === 'boolean' &&
    (r.encoding === 'utf8' || r.encoding === 'base64') &&
    typeof r.content === 'string'
  );
}

/** The `version` of every stored file that this code writes. */
const VERSION = 1;

export const MSG_NEWER_DATA =
  'A newer version of Claude Reviewer saved some of the data of this folder. It is left as it is: update Claude Reviewer to see it.';

/**
 * Stored by a newer version. Such a file is not damaged, only unknown here: it is never changed, deleted or taken for
 * another state of the file.
 */
export function isNewerRecord(v: unknown): boolean {
  const version = (v as { version?: unknown } | null | undefined)?.version;
  return typeof version === 'number' && version > VERSION;
}

export function sha256(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/** sha256 of the bytes a copy holds; null when the file did not exist. Comparable with `sha256` of the file's own bytes. */
export function recordHash(rec: BaselineRecord): string | null {
  return rec.existed ? sha256(decodeBaseline(rec)) : null;
}
