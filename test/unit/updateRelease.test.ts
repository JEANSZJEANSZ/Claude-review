import { describe, expect, it } from 'vitest';
import { compareVersions, pickRelease } from '../../src/update/release';

const META_URL = 'https://claude-review.pages.dev/metadata.json';
const meta = { version: '0.2.1', file: 'claude-review-0.2.1.vsix', sha256: 'AB', size: 10, minVscode: '1.90.0', notes: '- x' };

describe('compareVersions', () => {
  it('compares numerically, not as text', () => {
    expect(compareVersions('0.2.10', '0.2.9')).toBe(1);
    expect(compareVersions('0.2.0', '0.2.0')).toBe(0);
    expect(compareVersions('0.1.9', '0.2.0')).toBe(-1);
    expect(compareVersions('1.2', '1.2.0')).toBe(0);
  });
  it('puts a pre-release below its release', () => {
    expect(compareVersions('0.3.0-beta', '0.3.0')).toBe(-1);
    expect(compareVersions('0.3.0', '0.3.0-beta')).toBe(1);
  });
});

describe('pickRelease', () => {
  it('offers a newer release, with the file resolved next to metadata.json', () => {
    const r = pickRelease(meta, '0.2.0', '1.95.0', META_URL)!;
    expect(r.url).toBe('https://claude-review.pages.dev/claude-review-0.2.1.vsix');
    expect(r.sha256).toBe('ab');
    expect(r.mandatory).toBe(false);
  });
  it('offers nothing for the same or an older version', () => {
    expect(pickRelease(meta, '0.2.1', '1.95.0', META_URL)).toBeUndefined();
    expect(pickRelease(meta, '0.3.0', '1.95.0', META_URL)).toBeUndefined();
  });
  it('offers nothing when the editor is too old', () => {
    expect(pickRelease(meta, '0.2.0', '1.85.0', META_URL)).toBeUndefined();
  });
  it('refuses a plain http download address', () => {
    expect(pickRelease({ ...meta, url: 'http://example.com/x.vsix' }, '0.2.0', '1.95.0', META_URL)).toBeUndefined();
  });
  it('refuses malformed metadata', () => {
    expect(pickRelease(null, '0.2.0', '1.95.0', META_URL)).toBeUndefined();
    expect(pickRelease({ version: '0.2.1' }, '0.2.0', '1.95.0', META_URL)).toBeUndefined();
    expect(pickRelease('nope', '0.2.0', '1.95.0', META_URL)).toBeUndefined();
  });
  it('keeps mandatory', () => {
    expect(pickRelease({ ...meta, mandatory: true }, '0.2.0', '1.95.0', META_URL)!.mandatory).toBe(true);
  });
});
