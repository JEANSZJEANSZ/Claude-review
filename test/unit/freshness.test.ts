import { describe, expect, it } from 'vitest';
import { editPreservesBytes, eolOf, isStaleWrite } from '../../src/ui/freshness';

describe('isStaleWrite', () => {
  const doc = (version: number, text = 'x\n', isDirty = false) => ({ version, text, isDirty });

  it('is never stale when the document is closed at write time', () => {
    expect(isStaleWrite({ version: 3, text: 'x\n' }, undefined)).toBe(false);
  });
  it('is not stale without a stamp', () => {
    expect(isStaleWrite(undefined, doc(1))).toBe(false);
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
