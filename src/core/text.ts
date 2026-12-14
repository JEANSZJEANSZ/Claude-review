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

export type TextEncoding = 'utf8' | 'utf16le' | 'utf16be';

/** A file that is text for review: its encoding and decoded content (BOM excluded for UTF-16). */
export interface DecodedText {
  encoding: TextEncoding;
  text: string;
}

function swapped(buf: Buffer): Buffer {
  return Buffer.from(buf).swap16();
}

/**
 * Decode bytes as text. UTF-16 is recognised only by its BOM (FF FE = LE, FE FF = BE) and must
 * round-trip byte-exact (even length, no lone surrogates). Everything else follows isTextBuffer.
 * Returns undefined for binary.
 */
export function decodeTextBuffer(buf: Buffer): DecodedText | undefined {
  const le = buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe;
  const be = buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff;
  if (le || be) {
    const body = buf.subarray(2);
    if (body.length % 2 !== 0) return undefined;
    const text = (le ? body : swapped(body)).toString('utf16le');
    const back = encodeText(text, le ? 'utf16le' : 'utf16be');
    return back.equals(buf) ? { encoding: le ? 'utf16le' : 'utf16be', text } : undefined;
  }
  return isTextBuffer(buf) ? { encoding: 'utf8', text: buf.toString('utf8') } : undefined;
}

/** Inverse of decodeTextBuffer: UTF-16 gets its BOM back; utf8 is plain (a BOM stays in the text). */
export function encodeText(text: string, encoding: TextEncoding): Buffer {
  if (encoding === 'utf8') return Buffer.from(text, 'utf8');
  const body = Buffer.from(text, 'utf16le');
  return encoding === 'utf16le'
    ? Buffer.concat([Buffer.from([0xff, 0xfe]), body])
    : Buffer.concat([Buffer.from([0xfe, 0xff]), swapped(body)]);
}

/** A line with a CRLF ending read as LF: lines that differ only in their line ending compare equal. */
export function lineKey(line: string): string {
  return line.endsWith('\r\n') ? `${line.slice(0, -2)}\n` : line;
}

/** True when two texts differ at most in line endings (CRLF vs LF). A missing final newline still counts. */
export function sameIgnoringEol(a: string, b: string): boolean {
  return a === b || a.replace(/\r\n/g, '\n') === b.replace(/\r\n/g, '\n');
}

/** The line ending most lines of `text` use ('\n' when it has none). */
export function dominantEol(text: string): '\r\n' | '\n' {
  const crlf = (text.match(/\r\n/g) ?? []).length;
  const lf = (text.match(/\n/g) ?? []).length - crlf;
  return crlf > lf ? '\r\n' : '\n';
}

/** `line` with its CRLF / LF ending replaced by `eol` (a last line without an ending is left as is). */
export function withEol(line: string, eol: '\r\n' | '\n'): string {
  return line.endsWith('\n') ? line.replace(/\r?\n$/, eol) : line;
}
