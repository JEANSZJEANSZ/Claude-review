import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { checkDownload, checkSha256, compareVersions, pickRelease } from '../../src/update/release';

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
  it('accepts plain and pre-release versions only', () => {
    for (const version of ['1.2.3', '1.2.3-beta.1']) expect(pickRelease({ ...meta, version }, '0.2.0', '1.95.0', META_URL)!.version).toBe(version);
    const bad = ['9/../../x', '9.0.0-../../x', '9.0.0\\..\\x', '9.0.0 beta', ' 9.0.0', '9.0.0\n', '[x](command:y)', '9.0.0-[x](command:y)', `9.0.${'1'.repeat(5000)}`, `9.0.0-${'a'.repeat(5000)}`, '9', 'v9.0.0'];
    for (const version of bad) expect(pickRelease({ ...meta, version }, '0.2.0', '1.95.0', META_URL), version.slice(0, 40)).toBeUndefined();
  });
  it('keeps mandatory', () => {
    expect(pickRelease({ ...meta, mandatory: true }, '0.2.0', '1.95.0', META_URL)!.mandatory).toBe(true);
  });
});

describe('checking a download', () => {
  const data = Buffer.from('a package');
  const sha = createHash('sha256').update(data).digest('hex');

  it('accepts bytes that match the sha256', () => {
    expect(() => checkDownload(data, sha)).not.toThrow();
  });
  it('refuses bytes that do not match', () => {
    expect(() => checkDownload(Buffer.from('another'), sha)).toThrow(/does not match the sha256/);
  });
  it('refuses a release that lists no usable sha256', () => {
    for (const bad of ['', 'abc', 'z'.repeat(64)]) {
      expect(() => checkSha256(bad)).toThrow(/no sha256/);
      expect(() => checkDownload(data, bad)).toThrow(/no sha256/);
    }
  });
});
