import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { decodeBaseline, dominantEol, isTextBuffer, lineKey, sameIgnoringEol, splitLinesKeepEnds, withEol } from '../../src/core/text';

const fixture = (name: string): string => path.join(__dirname, '..', 'fixtures', name);

describe('splitLinesKeepEnds', () => {
  test.each(['a\r\nb\r\n', 'a\nb\r\nc', 'no newline', '', '\n\n', 'x\r\n\r\n'])('round-trip %j', t => {
    expect(splitLinesKeepEnds(t).join('')).toBe(t);
  });
  test('keeps terminators', () => {
    expect(splitLinesKeepEnds('a\r\nb\nc')).toEqual(['a\r\n', 'b\n', 'c']);
  });
  test('lone \r is not a line break', () => {
    expect(splitLinesKeepEnds('a\rb\n')).toEqual(['a\rb\n']);
  });
  test('empty string gives no lines', () => {
    expect(splitLinesKeepEnds('')).toEqual([]);
  });
});

describe('isTextBuffer', () => {
  test('plain utf8 text is text', () => {
    expect(isTextBuffer(Buffer.from('héllo\r\n', 'utf8'))).toBe(true);
  });
  test('NUL byte in first 8000 bytes is binary', () => {
    expect(isTextBuffer(Buffer.from([65, 0, 66]))).toBe(false);
  });
  test('invalid utf8 is binary', () => {
    expect(isTextBuffer(Buffer.from([0xff, 0xfe, 0x41]))).toBe(false);
  });
});

describe('fixtures', () => {
  test.each(['crlf.txt', 'mixed.txt', 'nofinalnl.txt'])('%s round-trips byte-exact', name => {
    const text = readFileSync(fixture(name)).toString('utf8');
    expect(splitLinesKeepEnds(text).join('')).toBe(text);
  });
  test('crlf.txt really contains CRLF (guards against git EOL rewriting)', () => {
    expect(readFileSync(fixture('crlf.txt')).toString('utf8')).toContain('\r\n');
  });
});

describe('decodeBaseline', () => {
  test('utf8 record decodes to string, base64 record to Buffer', () => {
    const base = { version: 1, relPath: 'a', existed: true, isBinary: false, capturedAt: '' } as const;
    expect(decodeBaseline({ ...base, encoding: 'utf8', content: 'hi' })).toBe('hi');
    expect(decodeBaseline({ ...base, isBinary: true, encoding: 'base64', content: 'AAEC/w==' })).toEqual(Buffer.from([0, 1, 2, 255]));
  });
});

describe('line ending helpers', () => {
  test('lineKey reads CRLF as LF', () => {
    expect(lineKey('a\r\n')).toBe('a\n');
    expect(lineKey('a\n')).toBe('a\n');
    expect(lineKey('a')).toBe('a');
  });
  test('sameIgnoringEol ignores CRLF vs LF but not a missing final newline', () => {
    expect(sameIgnoringEol('a\nb\n', 'a\r\nb\r\n')).toBe(true);
    expect(sameIgnoringEol('a\nb\n', 'a\nb')).toBe(false);
  });
  test('dominantEol picks the most common ending, LF on a tie or none', () => {
    expect(dominantEol('a\r\nb\r\nc\n')).toBe('\r\n');
    expect(dominantEol('a\nb\nc\r\n')).toBe('\n');
    expect(dominantEol('a\r\nb\n')).toBe('\n');
    expect(dominantEol('abc')).toBe('\n');
  });
  test('withEol swaps the ending, leaves an unterminated last line alone', () => {
    expect(withEol('a\n', '\r\n')).toBe('a\r\n');
    expect(withEol('a\r\n', '\n')).toBe('a\n');
    expect(withEol('a', '\r\n')).toBe('a');
  });
});
