import type { BaselineRecord } from '../shared/types';

/** Split text into lines; each element keeps its own `\n` (or `\r\n`) terminator. */
export function splitLinesKeepEnds(text: string): string[] {
  if (text === '') return [];
  const parts = text.split(/(?<=\n)/);
  if (parts[parts.length - 1] === '') parts.pop();
  return parts;
}

/** Decode a stored baseline: utf8 records become strings, base64 records become Buffers. */
export function decodeBaseline(rec: BaselineRecord): string | Buffer {
  return rec.encoding === 'base64' ? Buffer.from(rec.content, 'base64') : rec.content;
}

/** True when the buffer is text: no NUL in the first 8000 bytes and valid UTF-8 that round-trips byte-exact. */
export function isTextBuffer(buf: Buffer): boolean {
  if (buf.subarray(0, 8000).includes(0)) return false;
  return Buffer.from(buf.toString('utf8'), 'utf8').equals(buf);
}
