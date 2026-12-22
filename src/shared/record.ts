import { createHash } from 'node:crypto';
import { decodeBaseline } from '../core/text';
import type { BaselineRecord } from './types';

export function isBaselineRecord(v: unknown): v is BaselineRecord {
  const r = v as Partial<BaselineRecord> | null;
  return (
    !!r &&
    typeof r === 'object' &&
    r.version === 1 &&
    typeof r.relPath === 'string' &&
    r.relPath.length > 0 &&
    typeof r.existed === 'boolean' &&
    typeof r.isBinary === 'boolean' &&
    (r.encoding === 'utf8' || r.encoding === 'base64') &&
    typeof r.content === 'string'
  );
}

export function sha256(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/** sha256 of the bytes a copy holds; null when the file did not exist. Comparable with `sha256` of the file's own bytes. */
export function recordHash(rec: BaselineRecord): string | null {
  return rec.existed ? sha256(decodeBaseline(rec)) : null;
}
