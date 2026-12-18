import { describe, expect, it } from 'vitest';
import { pickRepo } from '../../src/commitMsg/pickRepo';

const repo = (fsPath: string) => ({ rootUri: { fsPath } });
const win = process.platform === 'win32';
const p = (s: string) => (win ? `C:\\${s.replace(/\//g, '\\')}` : `/${s}`);

describe('pickRepo', () => {
  const a = repo(p('ws/a'));
  const b = repo(p('ws/b'));

  it('uses the repo Source Control was invoked from', () => {
    expect(pickRepo([a, b], { fromScm: { fsPath: p('ws/b') }, pendingFiles: [p('ws/a/x.ts'), p('ws/a/y.ts')] })).toBe(b);
  });

  it('ignores a Source Control root that is not a known repo', () => {
    expect(pickRepo([a, b], { fromScm: { fsPath: p('elsewhere') }, pendingFiles: [p('ws/b/x.ts')] })).toBe(b);
  });

  it('otherwise uses the repo with the most pending files', () => {
    expect(pickRepo([a, b], { pendingFiles: [p('ws/a/1.ts'), p('ws/b/1.ts'), p('ws/b/2.ts')] })).toBe(b);
  });

  it('breaks a tie in favor of the first repo in list order', () => {
    expect(pickRepo([b, a], { pendingFiles: [p('ws/a/1.ts'), p('ws/b/1.ts')] })).toBe(b);
    expect(pickRepo([a, b], { pendingFiles: [p('ws/a/1.ts'), p('ws/b/1.ts')] })).toBe(a);
  });

  it('counts a file in a nested repo for the innermost repo only', () => {
    const outer = repo(p('ws'));
    const inner = repo(p('ws/sub'));
    const files = [p('ws/sub/1.ts'), p('ws/sub/2.ts'), p('ws/top.ts')];
    expect(pickRepo([outer, inner], { pendingFiles: files })).toBe(inner);
  });

  it('does not treat a sibling folder with a shared prefix as inside the repo', () => {
    const ab = repo(p('ws/ab'));
    expect(pickRepo([a, ab], { pendingFiles: [p('ws/ab/x.ts')] })).toBe(ab);
  });

  it('falls back to the only repo when no pending file is in a repo', () => {
    expect(pickRepo([a], { pendingFiles: [] })).toBe(a);
    expect(pickRepo([a], { pendingFiles: [p('other/x.ts')] })).toBe(a);
  });

  it('returns undefined when several repos remain undecided (caller shows a QuickPick)', () => {
    expect(pickRepo([a, b], { pendingFiles: [] })).toBeUndefined();
    expect(pickRepo([a, b], { pendingFiles: [p('other/x.ts')] })).toBeUndefined();
  });

  it('returns undefined with no repos', () => {
    expect(pickRepo([], { pendingFiles: [p('ws/a/x.ts')] })).toBeUndefined();
  });

  it.runIf(win)('matches Windows paths case-insensitively', () => {
    expect(pickRepo([a, b], { fromScm: { fsPath: 'c:\\WS\\B' }, pendingFiles: [] })).toBe(b);
    expect(pickRepo([a, b], { pendingFiles: ['c:\\ws\\B\\X.ts'] })).toBe(b);
  });
});
