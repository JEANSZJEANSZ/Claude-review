import path from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  baselinePath,
  fileId,
  projectId,
  statePath,
  storageDirFor,
  storageRoot,
  toRelPath,
} from '../../src/shared/paths';

describe.runIf(process.platform === 'win32')('win32 path behavior', () => {
  test('same project, different spelling, same id (win32)', () => {
    expect(projectId('C:\\Repo\\App')).toBe(projectId('c:/repo/app/'));
  });

  test('relPath inside project', () => {
    expect(toRelPath('C:/Repo', 'C:\\Repo\\src\\my file.ts')).toBe('src/my file.ts');
  });

  test('relPath outside project is undefined', () => {
    expect(toRelPath('C:/Repo', 'C:/Other/x.ts')).toBeUndefined();
    expect(toRelPath('C:/Repo', 'C:/Repo2/x.ts')).toBeUndefined();
  });

  test('fileId is case-insensitive on win32', () => {
    expect(fileId('src/A.ts')).toBe(fileId('SRC/a.ts'));
  });
});

describe('paths', () => {
  test('CLAUDE_REVIEW_HOME overrides root', () => {
    expect(storageRoot({ CLAUDE_REVIEW_HOME: '/tmp/x' })).toBe('/tmp/x');
  });

  test('storageRoot defaults to ~/.claude-review', () => {
    expect(storageRoot({})).toMatch(/[\\/]\.claude-review$/);
  });

  test('projectId is 16 hex chars', () => {
    expect(projectId('/some/project')).toMatch(/^[0-9a-f]{16}$/);
  });

  test('fileId is sha1 hex (40 chars)', () => {
    expect(fileId('src/a.ts')).toMatch(/^[0-9a-f]{40}$/);
  });

  test('toRelPath keeps original case and uses forward slashes', () => {
    const dir = process.platform === 'win32' ? 'C:/Repo' : '/repo';
    const file = process.platform === 'win32' ? 'C:/Repo/src/Mixed.ts' : '/repo/src/Mixed.ts';
    expect(toRelPath(dir, file)).toBe('src/Mixed.ts');
  });

  test('storageDirFor is <root>/<projectId>', () => {
    const env = { CLAUDE_REVIEW_HOME: '/tmp/x' };
    const dir = '/some/project';
    expect(storageDirFor(dir, env)).toBe(path.join('/tmp/x', projectId(dir)));
  });

  test('baselinePath and statePath layout', () => {
    const storage = path.join('/tmp/x', 'abc');
    expect(baselinePath(storage, 'src/a.ts')).toBe(
      path.join(storage, 'baselines', `${fileId('src/a.ts')}.json`),
    );
    expect(statePath(storage)).toBe(path.join(storage, 'state.json'));
  });
});
