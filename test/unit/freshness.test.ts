import { describe, expect, it } from 'vitest';
import { plural } from '../../src/shared/plural';
import { canRestampAfterReload, diskMark, diskStamp, editPreservesBytes, eolOf, isStaleWrite, readSettled } from '../../src/ui/freshness';

describe('isStaleWrite', () => {
  const doc = (version: number, text = 'x\n', isDirty = false) => ({ version, text, isDirty });

  it('is never stale when the document is closed at write time', () => {
    expect(isStaleWrite({ version: 3, text: 'x\n' }, undefined)).toBe(false);
  });
  it('refuses an open document that has no forWrite stamp', () => {
    expect(isStaleWrite(undefined, doc(1))).toBe(true);
    expect(isStaleWrite(undefined, undefined)).toBe(false);
  });
  it('compares versions when the doc was open at read time', () => {
    expect(isStaleWrite({ version: 3, text: 'x\n' }, doc(3))).toBe(false);
    expect(isStaleWrite({ version: 3, text: 'x\n' }, doc(4))).toBe(true);
  });
  it('doc opened after read: stale if dirty or showing different text', () => {
    expect(isStaleWrite({ version: undefined, text: 'x\n' }, doc(1, 'x\n'))).toBe(false);
    expect(isStaleWrite({ version: undefined, text: 'x\n' }, doc(1, 'x\n', true))).toBe(true);
    expect(isStaleWrite({ version: undefined, text: 'x\n' }, doc(1, 'y\n'))).toBe(true);
  });
  it('ignores EOL normalization of the document model', () => {
    expect(isStaleWrite({ version: undefined, text: 'a\r\nb\nc\r\n' }, doc(1, 'a\r\nb\r\nc\r\n'))).toBe(false);
  });
});

describe('eolOf / editPreservesBytes', () => {
  it('classifies line endings', () => {
    expect(eolOf('abc')).toBe('none');
    expect(eolOf('a\nb\n')).toBe('\n');
    expect(eolOf('a\r\nb\r\n')).toBe('\r\n');
    expect(eolOf('a\r\nb\n')).toBe('mixed');
    expect(eolOf('a\rb')).toBe('mixed');
  });
  it('allows the edit path only for a single EOL matching the document and no BOM', () => {
    expect(editPreservesBytes('a\nb\n', '\n')).toBe(true);
    expect(editPreservesBytes('abc', '\r\n')).toBe(true);
    expect(editPreservesBytes('a\nb\n', '\r\n')).toBe(false);
    expect(editPreservesBytes('a\r\nb\n', '\r\n')).toBe(false);
    expect(editPreservesBytes('﻿a\n', '\n')).toBe(false);
  });
});

describe('readSettled', () => {
  it('settled when nothing changed during the disk read', () => {
    expect(readSettled(undefined, undefined)).toBe(true);
    expect(readSettled({ version: 2, isDirty: false }, { version: 2, isDirty: false })).toBe(true);
  });
  it('unsettled when a keystroke, dirtying, open or close happened during the read', () => {
    expect(readSettled({ version: 2, isDirty: false }, { version: 3, isDirty: false })).toBe(false);
    expect(readSettled({ version: 2, isDirty: false }, { version: 2, isDirty: true })).toBe(false);
    expect(readSettled(undefined, { version: 1, isDirty: false })).toBe(false);
    expect(readSettled({ version: 1, isDirty: false }, undefined)).toBe(false);
  });
});

describe('plural', () => {
  it('pluralizes counts', () => {
    expect(plural(1, 'file')).toBe('1 file');
    expect(plural(0, 'file')).toBe('0 files');
    expect(plural(2, 'change')).toBe('2 changes');
  });
});

describe('diskMark / diskStamp', () => {
  it('marks bytes by hash and length; a missing file is null', () => {
    expect(diskMark(null)).toBeNull();
    expect(diskMark(Buffer.from('abc'))).toEqual({ sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad', length: 3 });
    expect(diskMark(Buffer.alloc(0))!.length).toBe(0);
  });
  it("a stamp does not keep the file's bytes", () => {
    const bytes = Buffer.alloc(5 * 1024 * 1024, 7);
    bytes[10] = 0; // binary
    const stamp = diskStamp(3, bytes);
    expect(JSON.stringify(stamp).length).toBeLessThan(1024);
    expect(stamp).toEqual({ version: 3, text: undefined, disk: diskMark(bytes) });
  });
  it('a stamp keeps the text of a text file: a document opened after the read is compared with it', () => {
    expect(diskStamp(undefined, Buffer.from('x\n'))).toEqual({ version: undefined, text: 'x\n', disk: diskMark(Buffer.from('x\n')) });
    expect(diskStamp(2, undefined)).toEqual({ version: 2, text: undefined, disk: null });
  });
});

describe('canRestampAfterReload', () => {
  const disk = Buffer.from('one\ntwo\n');
  const stamp = (over = {}) => ({ version: 3, text: 'one\ntwo\n', disk: diskMark(disk), ...over });
  const clean = (version: number) => ({ version, isDirty: false });

  it('allows a clean reload: version moved, no unsaved edits, disk bytes identical', () => {
    expect(canRestampAfterReload(stamp(), clean(4), Buffer.from('one\ntwo\n'), clean(4))).toBe(true);
  });
  it('refuses when the document has unsaved edits (typing), before or after the disk read', () => {
    expect(canRestampAfterReload(stamp(), { version: 4, isDirty: true }, disk, clean(4))).toBe(false);
    expect(canRestampAfterReload(stamp(), clean(4), disk, { version: 4, isDirty: true })).toBe(false);
  });
  it('refuses when the version changed again during the disk read (typing or a second reload)', () => {
    expect(canRestampAfterReload(stamp(), clean(4), disk, clean(5))).toBe(false);
  });
  it('refuses when the disk changed again after the read', () => {
    expect(canRestampAfterReload(stamp(), clean(4), Buffer.from('other\n'), clean(4))).toBe(false);
    expect(canRestampAfterReload(stamp(), clean(4), Buffer.from('one\nTWO\n'), clean(4))).toBe(false); // same length
    expect(canRestampAfterReload(stamp(), clean(4), null, clean(4))).toBe(false);
  });
  it('refuses when the read had no disk bytes (it came from an unsaved buffer)', () => {
    expect(canRestampAfterReload(stamp({ disk: undefined }), clean(4), disk, clean(4))).toBe(false);
  });
  it('treats a file missing at read and now as identical', () => {
    expect(canRestampAfterReload(stamp({ disk: null }), clean(4), null, clean(4))).toBe(true);
  });
  it('allows only one retry per stamp: never loops', () => {
    expect(canRestampAfterReload(stamp({ retried: true }), clean(4), disk, clean(4))).toBe(false);
  });
  it('does not apply without a stamped version or without an open document', () => {
    expect(canRestampAfterReload(stamp({ version: undefined }), clean(4), disk, clean(4))).toBe(false);
    expect(canRestampAfterReload(stamp(), undefined, disk, undefined)).toBe(false);
    expect(canRestampAfterReload(undefined, clean(4), disk, clean(4))).toBe(false);
  });
});
