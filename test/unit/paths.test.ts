import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  baselinePath,
  fileId,
  ownerRoot,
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
    // On Linux /home/<user>/.claude-review, on macOS /Users/<user>/.claude-review.
    expect(storageRoot({})).toBe(path.join(os.homedir(), '.claude-review'));
    expect(path.dirname(path.dirname(storageDirFor('/some/project', {})))).toBe(os.homedir());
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

describe('ownerRoot', () => {
  const mark = (env: NodeJS.ProcessEnv, dir: string) => {
    const sd = storageDirFor(dir, env);
    mkdirSync(sd, { recursive: true });
    writeFileSync(path.join(sd, 'root.json'), JSON.stringify({ projectDir: dir, owners: { [String(process.pid)]: { siblings: [dir] } } }));
  };
  const setup = () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'cr-own-home-'));
    const base = mkdtempSync(path.join(os.tmpdir(), 'cr-own-base-'));
    return { env: { CLAUDE_REVIEW_HOME: home } as NodeJS.ProcessEnv, base, done: () => [home, base].forEach((d) => rmSync(d, { recursive: true, force: true })) };
  };

  test('undefined when no ancestor is marked', () => {
    const { env, base, done } = setup();
    expect(ownerRoot(path.join(base, 'a', 'x.ts'), env)).toBeUndefined();
    done();
  });
  test('finds the marked ancestor', () => {
    const { env, base, done } = setup();
    mark(env, path.join(base, 'backend'));
    expect(ownerRoot(path.join(base, 'backend', 'src', 'x.ts'), env)).toBe(path.join(base, 'backend'));
    expect(ownerRoot(path.join(base, 'frontend', 'x.ts'), env)).toBeUndefined();
    done();
  });
  test('old-format and dead-pid markers are not live', () => {
    const { env, base, done } = setup();
    const a = path.join(base, 'old');
    const b = path.join(base, 'dead');
    for (const [dir, body] of [
      [a, { projectDir: a, siblings: [a] }],
      [b, { projectDir: b, owners: { '2147483646': { siblings: [b] } } }],
    ] as const) {
      const sd = storageDirFor(dir, env);
      mkdirSync(sd, { recursive: true });
      writeFileSync(path.join(sd, 'root.json'), JSON.stringify(body));
    }
    expect(ownerRoot(path.join(a, 'x.ts'), env)).toBeUndefined();
    expect(ownerRoot(path.join(b, 'x.ts'), env)).toBeUndefined();
    done();
  });
  test('nearest marked ancestor wins', () => {
    const { env, base, done } = setup();
    mark(env, path.join(base, 'app'));
    mark(env, path.join(base, 'app', 'packages', 'ui'));
    expect(ownerRoot(path.join(base, 'app', 'packages', 'ui', 'b.ts'), env)).toBe(path.join(base, 'app', 'packages', 'ui'));
    expect(ownerRoot(path.join(base, 'app', 'packages', 'other.ts'), env)).toBe(path.join(base, 'app'));
    done();
  });
});
