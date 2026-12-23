import { describe, expect, it } from 'vitest';
import { neighbour } from '../../src/ui/fileNav';

const files = ['a.ts', 'b.ts', 'c.ts'];
const at = (name: string) => (f: string) => f === name;

describe('neighbour', () => {
  it('gives the next file', () => {
    expect(neighbour(files, at('a.ts'), 1)).toBe('b.ts');
  });

  it('gives the previous file', () => {
    expect(neighbour(files, at('c.ts'), -1)).toBe('b.ts');
  });

  it('goes around the end in both directions', () => {
    expect(neighbour(files, at('c.ts'), 1)).toBe('a.ts');
    expect(neighbour(files, at('a.ts'), -1)).toBe('c.ts');
  });

  it('gives the first or last file when the current one is not in the list', () => {
    expect(neighbour(files, at('other.ts'), 1)).toBe('a.ts');
    expect(neighbour(files, at('other.ts'), -1)).toBe('c.ts');
  });

  it('gives the only file again', () => {
    expect(neighbour(['a.ts'], at('a.ts'), 1)).toBe('a.ts');
  });

  it('gives nothing for an empty list', () => {
    expect(neighbour([], at('a.ts'), 1)).toBeUndefined();
    expect(neighbour([], at('a.ts'), -1)).toBeUndefined();
  });
});
