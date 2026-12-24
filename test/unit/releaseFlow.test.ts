import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { newerThanLive } from '../../scripts/lib/releaseChecks.mjs';
import { runRelease } from '../../scripts/lib/releaseFlow.mjs';

const SHA = 'c'.repeat(40);
const TOKEN = 'secret-token-value';
let root = '';
let logs: string[];
let calls: { line: string; env?: Record<string, string> }[];
let requests: string[];
let answers: { commit: number; tests: string; tag: number; live: string | undefined };
/** Command lines that fail, by a part of their text. */
let failing: string[];
let gh: boolean;
let dirtyAfterBuild: string;
/** What `git ls-remote` prints for main; undefined: GitHub cannot be reached. */
let remoteMain: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cr-release-'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'demo', publisher: 'demo-pub', version: '1.2.3', engines: { vscode: '^1.90.0' } }));
  writeFileSync(join(root, 'CHANGELOG.md'), '## 1.2.3\n- something new\n');
  mkdirSync(join(root, 'node_modules', 'ovsx'), { recursive: true });
  writeFileSync(join(root, 'node_modules', 'ovsx', 'package.json'), JSON.stringify({ bin: { ovsx: 'lib/ovsx' } }));
  logs = [];
  calls = [];
  requests = [];
  failing = [];
  answers = { commit: 200, tests: 'success', tag: 404, live: '1.2.2' };
  gh = true;
  dirtyAfterBuild = '';
  remoteMain = `${SHA}\trefs/heads/main\n`;
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function run(cmd: string, args: string[], options: { env?: Record<string, string> } = {}) {
  const line = [cmd === process.execPath ? 'node' : cmd, ...args].join(' ').replaceAll('\\', '/');
  calls.push({ line, env: options.env });
  const ok = (stdout = '') => ({ status: 0, stdout });
  if (failing.some((f) => line.includes(f))) return { status: 1, stdout: '' };
  if (line.startsWith('gh ') && !gh) return { status: null, stdout: '' };
  if (line === 'git symbolic-ref --short -q HEAD') return ok('main\n');
  if (line.startsWith('git status')) return ok(calls.some((c) => c.line.includes('vsce package')) ? dirtyAfterBuild : '');
  if (line === 'git ls-remote origin refs/heads/main') return remoteMain === undefined ? { status: 128, stdout: '' } : ok(remoteMain);
  if (line === 'git rev-parse HEAD') return ok(`${SHA}\n`);
  if (line === 'git remote get-url origin') return ok('https://github.com/demo-owner/demo-repo.git\n');
  if (line.includes('vsce package')) writeFileSync(join(root, 'demo-1.2.3.vsix'), 'normal');
  if (line.includes('package-store.mjs')) writeFileSync(join(root, 'demo-1.2.3-store.vsix'), 'store');
  return ok();
}

async function fetch(url: string) {
  requests.push(url);
  const reply = (status: number, body: unknown = {}) => ({ status, json: async () => body });
  if (url.endsWith('.pages.dev/metadata.json')) return reply(answers.live ? 200 : 503, { version: answers.live });
  if (url.includes('/check-runs')) {
    const check_runs = ['ubuntu', 'windows', 'macos'].map((os) => ({ name: `Test (${os}-latest)`, status: 'completed', conclusion: answers.tests }));
    return reply(200, { check_runs });
  }
  if (url.includes('/git/ref/tags/')) return reply(answers.tag);
  return reply(answers.commit);
}

const release = (argv: string[] = [], env: Record<string, string> = {}) => runRelease({ root, argv, env, run, fetch, log: (l: string) => void logs.push(l) });
const published = () => calls.map((c) => c.line).filter((l) => /pages deploy|release create|vsce publish|ovsx publish/.test(l));
const output = () => logs.join('\n');

describe('release', () => {
  it('publishes to the update site, then makes the GitHub release with the package and its sha256', async () => {
    expect(await release()).toBe(0);
    const [site, hub, ...rest] = published();
    expect(rest).toEqual([]);
    expect(site).toContain('wrangler.js pages deploy');
    expect(hub).toContain('gh release create v1.2.3');
    expect(hub).toContain(`--target ${SHA}`);
    expect(hub).toContain('--repo demo-owner/demo-repo');
    expect(hub).toContain('demo-1.2.3.vsix.sha256');
    const sha = createHash('sha256').update('normal').digest('hex');
    expect(readFileSync(join(root, 'release', 'demo-1.2.3.vsix.sha256'), 'utf8')).toBe(`${sha}  demo-1.2.3.vsix\n`);
    expect(JSON.parse(readFileSync(join(root, 'release', 'metadata.json'), 'utf8')).sha256).toBe(sha);
    expect(requests).toContain(`https://api.github.com/repos/demo-owner/demo-repo/commits/${SHA}/check-runs?per_page=100&filter=latest`);
  });

  it('always builds the package anew', async () => {
    writeFileSync(join(root, 'demo-1.2.3.vsix'), 'old build');
    await release();
    expect(readFileSync(join(root, 'release', 'demo-1.2.3.vsix'), 'utf8')).toBe('normal');
  });

  it('does nothing when the tests failed', async () => {
    answers.tests = 'failure';
    expect(await release()).toBe(1);
    expect(calls.some((c) => /vsce|wrangler|release create/.test(c.line))).toBe(false);
    expect(output()).toMatch(/Nothing was published/);
  });

  it.each([
    ['has this version already', '1.2.3', /already has 1\.2\.3/],
    ['has a higher version', '1.3.0', /already has 1\.3\.0/],
    ['cannot be read', undefined, /Could not read the version/],
  ])('publishes nothing when the update site %s, also without a tag', async (_case, live, message) => {
    answers.live = live;
    expect(await release()).toBe(1);
    expect(output()).toMatch(message);
    expect(published()).toEqual([]);
  });

  it.each([
    ['1.10.0', '1.9.9', true], ['1.2.3', '1.2.3-beta.1', true], ['1.2.3-beta.2', '1.2.3-beta.1', false], ['1.2.3', undefined, false],
  ])('%s after %s: %s', (version, live, ok) => expect(newerThanLive(version, live).ok).toBe(ok));

  it.each([
    ['is another commit', `${'d'.repeat(40)}\trefs/heads/main\n`, /another commit/],
    ['is missing', '', /no main branch/],
    ['cannot be read', undefined, /could not reach/i],
  ])('publishes nothing when main on GitHub %s, and the dry run says so', async (_case, answer, message) => {
    remoteMain = answer;
    for (const argv of [[], ['--dry-run']]) {
      logs = [];
      expect(await release(argv)).toBe(1);
      expect(output()).toMatch(message);
    }
    expect(published()).toEqual([]);
  });

  it('refuses a version whose tag is already on GitHub', async () => {
    answers.tag = 200;
    expect(await release()).toBe(1);
    expect(published()).toEqual([]);
    expect(output()).toContain('v1.2.3');
  });

  it('dry run reports every check and publishes nothing', async () => {
    answers.commit = 422;
    expect(await release(['--dry-run', '--store', 'marketplace'])).toBe(1);
    expect(published()).toEqual([]);
    expect(output()).toMatch(/not on GitHub/);
    expect(output()).toMatch(/VSCE_PAT/);
    expect(existsSync(join(root, 'release', 'metadata.json'))).toBe(true);
    answers.commit = 200;
    logs = [];
    expect(await release(['--dry-run'])).toBe(0);
    expect(published()).toEqual([]);
  });

  it('says which step is left without gh', async () => {
    gh = false;
    expect(await release()).toBe(0);
    expect(published()).toHaveLength(1);
    expect(output()).toMatch(/by hand/);
    expect(output()).toContain('demo-1.2.3.vsix.sha256');
  });

  it('stops before anything when a store has no token', async () => {
    expect(await release(['--store', 'openvsx'])).toBe(1);
    expect(published()).toEqual([]);
    expect(output()).toContain('OVSX_PAT');
  });

  it('publishes the store package and keeps the token out of the output and out of other programs', async () => {
    expect(await release(['--store', 'marketplace'], { VSCE_PAT: TOKEN })).toBe(0);
    const store = calls.filter((c) => c.line.includes('vsce publish'));
    expect(store).toHaveLength(1);
    expect(store[0].line).toContain('demo-1.2.3-store.vsix');
    expect(store[0].env?.VSCE_PAT).toBe(TOKEN);
    for (const c of calls) if (c !== store[0]) expect(c.env?.VSCE_PAT).toBeUndefined();
    expect(calls.map((c) => c.line).join('\n') + output()).not.toContain(TOKEN);
  });

  it('says nothing is published when the site fails', async () => {
    failing = ['pages deploy'];
    expect(await release()).toBe(1);
    expect(published()).toHaveLength(1);
    expect(output()).toMatch(/Nothing else was published/);
  });

  it('says what is published and what is not when GitHub fails', async () => {
    failing = ['release create'];
    expect(await release(['--store', 'openvsx'], { OVSX_PAT: TOKEN })).toBe(1);
    expect(published().some((l) => l.includes('ovsx'))).toBe(false);
    expect(output()).toMatch(/Published: update site/);
    expect(output()).toMatch(/Not published: GitHub release, Open VSX/);
    expect(output()).toContain('demo-1.2.3-store.vsix');
    expect(output()).toMatch(/do not run the release again/i);
  });

  it('says what is published and what is not when a store fails', async () => {
    failing = ['vsce publish'];
    expect(await release(['--store', 'marketplace'], { VSCE_PAT: TOKEN })).toBe(1);
    expect(output()).toMatch(/Published: update site, GitHub release/);
    expect(output()).toMatch(/Not published: Visual Studio Marketplace/);
  });

  it('publishes nothing when the build fails', async () => {
    failing = ['vsce package'];
    expect(await release()).toBe(1);
    expect(published()).toEqual([]);
  });

  it('publishes nothing when the build changes files of the repository', async () => {
    dirtyAfterBuild = ' M THIRD-PARTY-NOTICES.md\n';
    expect(await release()).toBe(1);
    expect(published()).toEqual([]);
    expect(output()).toMatch(/build changed files/);
  });

  it('still lists the GitHub release as open when gh is missing and a store fails', async () => {
    gh = false;
    failing = ['vsce publish'];
    expect(await release(['--store', 'marketplace'], { VSCE_PAT: TOKEN })).toBe(1);
    expect(output()).toMatch(/Not published: GitHub release, Visual Studio Marketplace/);
    expect(output()).toContain('releases/new');
  });
});
