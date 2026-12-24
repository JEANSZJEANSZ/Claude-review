// Pure parts of scripts/release.mjs: the arguments and what has to be true before anything is published.

export const TEST_JOBS = ['Test (ubuntu-latest)', 'Test (windows-latest)', 'Test (macos-latest)'];
export const STORES = {
  marketplace: { title: 'Visual Studio Marketplace', token: 'VSCE_PAT' },
  openvsx: { title: 'Open VSX', token: 'OVSX_PAT' },
};

/** Throws on anything unknown: a mistyped `--dry-run` must never start a real release. */
export function parseArgs(argv) {
  const result = { dryRun: false, stores: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--dry-run') {
      result.dryRun = true;
      continue;
    }
    const match = /^--store(?:=(.*))?$/.exec(argv[i]);
    if (!match) throw new Error(`unknown argument "${argv[i]}". Known: --dry-run, --store marketplace, --store openvsx.`);
    const store = match[1] ?? argv[++i];
    if (!Object.hasOwn(STORES, store)) throw new Error('--store needs "marketplace" or "openvsx".');
    if (!result.stores.includes(store)) result.stores.push(store);
  }
  return result;
}

/** Owner and repository of a GitHub remote address, else undefined. */
export function parseRemote(url) {
  const match = /^(?:https:\/\/(?:[^/@]*@)?github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(String(url).trim());
  return match ? { owner: match[1], repo: match[2] } : undefined;
}

/** What GitHub's answer to "show this commit" means. 0: no answer. */
export function commitState(status) {
  if (status === 200) return 'found';
  return status === 404 || status === 422 ? 'absent' : 'unknown';
}

/** The state of the three test jobs from the check runs of one commit. */
export function testState(checkRuns) {
  const found = { missing: [], running: [], failed: [] };
  for (const job of TEST_JOBS) {
    // A skipped run tested nothing.
    const runs = checkRuns.filter((r) => r.name === job && r.conclusion !== 'skipped');
    if (!runs.length) found.missing.push(job);
    else if (runs.some((r) => r.status !== 'completed')) found.running.push(job);
    else {
      // The same commit can be tested for several branches: the newest run counts.
      const newest = runs.reduce((a, b) => (String(b.started_at) > String(a.started_at) || (b.started_at === a.started_at && b.id > a.id) ? b : a));
      if (newest.conclusion !== 'success') found.failed.push(job);
    }
  }
  for (const state of ['failed', 'running', 'missing']) {
    if (found[state].length) return { state, detail: found[state].join(', ') };
  }
  return { state: 'passed', detail: '' };
}

const TEST_PROBLEMS = {
  failed: 'Tests failed on GitHub',
  running: 'Tests are still running on GitHub',
  missing: 'GitHub has no test run for this commit',
  unknown: 'Could not read the tests from GitHub, try again later',
};

/**
 * `branch`: '' when detached. `dirty`: output of `git status`, undefined when git failed. `remoteMain`: the commit that
 * main on GitHub is at right now, '' when there is no such branch, undefined when GitHub could not be reached.
 */
export function preReleaseChecks({ branch, dirty, head, remoteMain, commit, tests }) {
  const check = (name, ok, message) => ({ name, ok, message: ok ? '' : message });
  const files = (dirty ?? '').split('\n').filter((l) => l.trim());
  return [
    check('branch is main', branch === 'main', `The branch is ${branch ? `"${branch}"` : 'not known'}. Release from main.`),
    check(
      'nothing uncommitted',
      dirty !== undefined && !files.length,
      dirty === undefined ? 'Could not run "git status".' : `Commit or remove these first:\n${files.slice(0, 10).join('\n')}`,
    ),
    check(
      'commit is on GitHub',
      commit.state === 'found',
      commit.state === 'absent' ? 'This commit is not on GitHub. Push it first.' : 'Could not ask GitHub about this commit, try again later.',
    ),
    check(
      'main on GitHub is this commit',
      !!head && remoteMain === head,
      remoteMain === undefined
        ? 'Could not reach GitHub to read its main branch, try again later.'
        : remoteMain === ''
          ? 'GitHub has no main branch. Push main first.'
          : 'main on GitHub is at another commit. Push or pull main so that both are the same.',
    ),
    check('tests passed on all three systems', tests.state === 'passed', `${TEST_PROBLEMS[tests.state]}${tests.detail ? `: ${tests.detail}` : '.'}`),
  ];
}

/** Body of the CHANGELOG.md section "## <version>", trimmed; '' when there is none. */
/** `live`: the version on the update site. A user is only offered a higher one, and one version must stay one package. */
export function newerThanLive(version, live) {
  const parts = (v) => /^(\d+)\.(\d+)\.(\d+)(-.+)?$/.exec(String(v));
  const [a, b] = [parts(version), parts(live)];
  if (!a || !b) return { ok: false, message: 'The update site or package.json has a version that cannot be read.' };
  const i = [1, 2, 3].find((n) => a[n] !== b[n]);
  // The same numbers: only a final release after its pre-release counts as newer.
  const ok = i === undefined ? !a[4] && !!b[4] : Number(a[i]) > Number(b[i]);
  return { ok, message: ok ? '' : `The update site already has ${live}. Set a higher version in package.json.` };
}

export function changelogFor(text, version) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const start = lines.findIndex((l) => l.trim() === `## ${version}`);
  if (start < 0) return '';
  let end = lines.findIndex((l, i) => i > start && l.startsWith('## '));
  if (end < 0) end = lines.length;
  return lines.slice(start + 1, end).join('\n').trim();
}
