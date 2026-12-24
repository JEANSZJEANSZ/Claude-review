import { describe, expect, it } from 'vitest';
import { changelogFor, commitState, parseArgs, parseRemote, preReleaseChecks, testState } from '../../scripts/lib/releaseChecks.mjs';

const OS = ['ubuntu-latest', 'windows-latest', 'macos-latest'];
let id = 0;
const run = (os: string, conclusion: string | null = 'success', status = 'completed', started = '2026-01-01T00:00:00Z') => ({
  id: ++id,
  name: `Test (${os})`,
  status,
  conclusion,
  started_at: started,
});
const passed = () => OS.map((os) => run(os));
const HEAD = 'a'.repeat(40);
const facts = { head: HEAD, remoteMain: HEAD, branch: 'main', dirty: '', commit: { state: 'found' }, tests: { state: 'passed', detail: '' } };
const failures = (change: object) => preReleaseChecks({ ...facts, ...change }).filter((c) => !c.ok);

describe('testState', () => {
  it('passes when all three systems passed', () => {
    expect(testState(passed()).state).toBe('passed');
  });
  it('is missing when a system has no run, or only a skipped one', () => {
    expect(testState([]).state).toBe('missing');
    expect(testState(passed().slice(1))).toMatchObject({ state: 'missing', detail: expect.stringContaining('ubuntu-latest') });
    expect(testState([...passed().slice(1), run('ubuntu-latest', 'skipped')]).state).toBe('missing');
  });
  it('is running while any run is not finished', () => {
    expect(testState([...passed(), run('macos-latest', null, 'in_progress')]).state).toBe('running');
    expect(testState([...passed().slice(1), run('ubuntu-latest', null, 'queued')]).state).toBe('running');
  });
  it('fails when one of the three failed', () => {
    for (const os of OS) {
      const runs = passed().map((r) => (r.name === `Test (${os})` ? { ...r, conclusion: 'failure' } : r));
      expect(testState(runs)).toMatchObject({ state: 'failed', detail: expect.stringContaining(os) });
    }
  });
  it('lets the newest run of a system decide', () => {
    const later = '2026-01-02T00:00:00Z';
    expect(testState([...passed(), run('macos-latest', 'cancelled', 'completed', later)]).state).toBe('failed');
    expect(testState([run('macos-latest', 'failure'), run('macos-latest', 'success', 'completed', later), ...passed().slice(0, 2)]).state).toBe('passed');
  });
  it('ignores other jobs', () => {
    expect(testState([...passed(), { ...run('x', 'failure'), name: 'Lint' }]).state).toBe('passed');
  });
});

describe('commitState', () => {
  it('reads the answer of GitHub', () => {
    expect(commitState(200)).toBe('found');
    expect(commitState(422)).toBe('absent');
    expect(commitState(404)).toBe('absent');
    expect(commitState(403)).toBe('unknown');
    expect(commitState(0)).toBe('unknown');
  });
});

describe('preReleaseChecks', () => {
  it('passes a clean, tested main', () => {
    expect(failures({})).toEqual([]);
  });
  it('refuses another branch or a detached head', () => {
    expect(failures({ branch: 'feat/x' })[0].message).toContain('feat/x');
    expect(failures({ branch: '' })).toHaveLength(1);
  });
  it('refuses uncommitted files', () => {
    expect(failures({ dirty: ' M a.ts\n?? b.ts\n' })[0].message).toContain('a.ts');
  });
  it('refuses when git could not be read', () => {
    expect(failures({ dirty: undefined })).toHaveLength(1);
  });
  it('refuses a commit that is not on GitHub', () => {
    expect(failures({ commit: { state: 'absent' } })[0].message).toMatch(/not on GitHub/);
    expect(failures({ commit: { state: 'unknown' } })[0].message).toMatch(/could not/i);
  });
  it('refuses when main on GitHub is another commit', () => {
    expect(failures({ remoteMain: 'b'.repeat(40) })[0].message).toMatch(/another commit/);
  });
  it('refuses when GitHub has no main branch', () => {
    expect(failures({ remoteMain: '' })[0].message).toMatch(/no main branch/);
  });
  it('refuses when GitHub cannot be reached', () => {
    expect(failures({ remoteMain: undefined })[0].message).toMatch(/could not reach/i);
  });
  it.each(['missing', 'running', 'failed', 'unknown'])('refuses tests that are %s', (state) => {
    expect(failures({ tests: { state, detail: 'Test (macos-latest)' } })).toHaveLength(1);
  });
});

describe('parseRemote', () => {
  it('reads owner and repo from the usual forms', () => {
    for (const url of [
      'https://github.com/demo-owner/demo-repo.git',
      'https://github.com/demo-owner/demo-repo',
      'git@github.com:demo-owner/demo-repo.git',
      'ssh://git@github.com/demo-owner/demo-repo.git\n',
    ])
      expect(parseRemote(url)).toEqual({ owner: 'demo-owner', repo: 'demo-repo' });
  });
  it('refuses another host', () => {
    expect(parseRemote('https://example.com/demo-owner/demo-repo.git')).toBeUndefined();
    expect(parseRemote('https://github.com.example.com/a/b')).toBeUndefined();
  });
});

describe('parseArgs', () => {
  it('reads the dry run and the stores', () => {
    expect(parseArgs([])).toEqual({ dryRun: false, stores: [] });
    expect(parseArgs(['--dry-run', '--store', 'openvsx', '--store=marketplace'])).toEqual({ dryRun: true, stores: ['openvsx', 'marketplace'] });
  });
  // A mistyped --dry-run must never start a real release.
  it('refuses anything it does not know', () => {
    for (const argv of [['--dryrun'], ['--store'], ['--store', 'npm'], ['extra']]) expect(() => parseArgs(argv)).toThrow();
  });
});

describe('changelogFor', () => {
  it('returns the section of the version', () => {
    expect(changelogFor('# C\r\n\r\n## 0.9.0\r\n\r\n- a\r\n\r\n## 0.8.0\r\n- b\r\n', '0.9.0')).toBe('- a');
    expect(changelogFor('## 0.8.0\n- b', '0.9.0')).toBe('');
  });
});
