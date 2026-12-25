// The release, step by step. Programs, the network and the output come from the caller, so tests can fake them.
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { changelogFor, commitState, newerThanLive, parseArgs, parseRemote, preReleaseChecks, STORES, testState } from './releaseChecks.mjs';

/**
 * `run(command, args, { env, inherit })` returns `{ status, stdout }` and starts the command without a shell.
 * Returns the exit code.
 */
export async function runRelease({ root, argv, env, run, fetch, log }) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    log(`release: ${e.message}`);
    return 1;
  }
  const { dryRun, stores } = args;
  const project = env.CR_PAGES_PROJECT || 'claude-review';

  // Only the store's own publish step sees a token.
  // A git that asks for a password would leave the release waiting.
  const plain = { ...env, GIT_TERMINAL_PROMPT: '0' };
  for (const { token } of Object.values(STORES)) delete plain[token];
  const exec = (command, commandArgs, options = {}) => run(command, commandArgs, { env: plain, ...options });
  const git = (...a) => {
    const r = exec('git', a);
    return r.status === 0 ? r.stdout.trim() : undefined;
  };
  const node = (script, scriptArgs, options) => exec(process.execPath, [join(root, script), ...scriptArgs], { inherit: true, ...options });

  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const tag = `v${pkg.version}`;
  const file = `${pkg.name}-${pkg.version}.vsix`;
  const shaFile = `${file}.sha256`;
  const storeFile = `${pkg.name}-${pkg.version}-store.vsix`;
  const notes = changelogFor(readFileSync(join(root, 'CHANGELOG.md'), 'utf8'), pkg.version);

  const branch = git('symbolic-ref', '--short', '-q', 'HEAD') ?? '';
  const dirty = git('status', '--porcelain', '--untracked-files=all');
  const sha = git('rev-parse', 'HEAD');
  const remote = parseRemote(git('remote', 'get-url', 'origin') ?? '');
  // Asked live: the local origin/main can be old.
  const remoteMain = git('ls-remote', 'origin', 'refs/heads/main')?.split(/\s/)[0];

  const api = async (path) => {
    try {
      const response = await fetch(`https://api.github.com/repos/${remote.owner}/${remote.repo}/${path}`, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'release-script' },
        signal: AbortSignal.timeout(15000),
      });
      return { status: response.status, body: response.status === 200 ? await response.json() : undefined };
    } catch {
      return { status: 0 };
    }
  };

  let commit = { state: 'unknown' };
  let tests = { state: 'unknown', detail: '' };
  let tagStatus = 0;
  if (remote && sha) {
    commit = { state: commitState((await api(`commits/${sha}`)).status) };
    const runs = await api(`commits/${sha}/check-runs?per_page=100&filter=latest`);
    if (Array.isArray(runs.body?.check_runs)) tests = testState(runs.body.check_runs);
    tagStatus = (await api(`git/ref/tags/${tag}`)).status;
  }

  // The tag can be missing for a published version: it is made by hand when gh is not there.
  let live = { ok: false, message: `Could not read the version on https://${project}.pages.dev, try again later.` };
  try {
    const response = await fetch(`https://${project}.pages.dev/metadata.json`, { cache: 'no-store', signal: AbortSignal.timeout(15000) });
    if (response.status === 200) live = newerThanLive(pkg.version, (await response.json()).version);
  } catch {
    // stays "could not read"
  }

  const checks = preReleaseChecks({ branch, dirty, head: sha, remoteMain, commit, tests });
  const add = (name, ok, message) => checks.push({ name, ok, message: ok ? '' : message });
  add('origin is on GitHub', !!remote, 'The git remote "origin" is not a GitHub address.');
  add(
    `${tag} is not released yet`,
    tagStatus === 404,
    tagStatus === 200 ? `GitHub already has the tag ${tag}. Set a new version in package.json.` : 'Could not ask GitHub about the tag, try again later.',
  );
  add('newer than the version on the update site', live.ok, live.message);
  add('publisher is set', pkg.publisher !== 'local', 'package.json still has "publisher": "local". Set the real publisher first.');
  add('CHANGELOG.md has this version', !!notes, `CHANGELOG.md has no "## ${pkg.version}" section. Write it before releasing.`);
  for (const store of stores) {
    const { title, token } = STORES[store];
    add(`token for ${title}`, !!env[token], `Set the environment variable ${token} to your ${title} token.`);
    if (store === 'openvsx')
      add('ovsx is installed', !!ovsxBin(root), 'Publishing to Open VSX needs the "ovsx" package: npm install --save-dev ovsx');
  }

  log(`Release ${pkg.publisher}.${pkg.name} ${pkg.version}${dryRun ? ' (dry run)' : ''}`);
  for (const c of checks) log(c.ok ? `  ok   ${c.name}` : `  FAIL ${c.name}: ${c.message}`);
  const passed = checks.every((c) => c.ok);
  if (!passed && !dryRun) {
    log('Nothing was published.');
    return 1;
  }

  // Without a logged-in gh the GitHub release is left to the person. Better to know that before the first upload.
  const useGh = exec('gh', ['--version']).status === 0 && exec('gh', ['auth', 'status', '--hostname', 'github.com']).status === 0;

  // Always a new build: an older .vsix in the folder need not be the commit that was tested.
  rmSync(join(root, file), { force: true });
  const built = node(join('node_modules', '@vscode', 'vsce', 'vsce'), ['package', '--no-dependencies', '--allow-missing-repository', '--skip-license']);
  if (built.status !== 0 || !existsSync(join(root, file))) return buildFailed(log, file);
  if (stores.length) {
    rmSync(join(root, storeFile), { force: true });
    if (node(join('scripts', 'package-store.mjs'), []).status !== 0 || !existsSync(join(root, storeFile))) return buildFailed(log, storeFile);
  }
  if (!dryRun && (git('rev-parse', 'HEAD') !== sha || git('status', '--porcelain', '--untracked-files=all') !== '')) {
    log('The build changed files in the repository, or the commit changed. Commit, test and run the release again. Nothing was published.');
    return 1;
  }

  const bytes = readFileSync(join(root, file));
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const site = join(root, 'release');
  writeSite(site, pkg, file, bytes, sha256, notes);
  log(`  ${file}  ${(bytes.length / 1048576).toFixed(2)} MB  sha256 ${sha256}`);

  const repo = remote ? `${remote.owner}/${remote.repo}` : '<owner>/<repo>';
  const ghArgs = [
    'release', 'create', tag, join(root, file), join(site, shaFile),
    '--repo', repo, '--target', sha ?? '<commit>', '--title', `Claude Reviewer ${pkg.version}`, '--notes-file', join(site, 'notes.md'),
  ];
  const byHand =
    `open https://github.com/${repo}/releases/new, create the tag ${tag} on commit ${sha}, attach ${file} and release/${shaFile}, ` +
    'and paste release/notes.md as the text.';

  const steps = [
    {
      name: 'update site',
      does: `deploy the folder release/ to the Cloudflare Pages project "${project}"`,
      go: () =>
        node(join('node_modules', 'wrangler', 'bin', 'wrangler.js'), ['pages', 'deploy', site, '--project-name', project, '--branch', 'main', '--commit-dirty=true']),
      again: `Check which version https://${project}.pages.dev/metadata.json shows, then run the release again.`,
    },
    {
      name: 'GitHub release',
      does: useGh ? `make the GitHub release ${tag} with ${file} and its sha256` : `left to you, "gh" is not installed or not logged in: ${byHand}`,
      go: useGh ? () => exec('gh', ghArgs, { inherit: true }) : undefined,
      again: `By hand: ${byHand}`,
    },
    ...stores.map((store) => {
      const { title, token } = STORES[store];
      const tool = store === 'marketplace' ? 'vsce' : 'ovsx';
      const toolArgs = store === 'marketplace' ? ['publish', '--packagePath', join(root, storeFile)] : ['publish', join(root, storeFile)];
      return {
        name: title,
        does: `publish ${storeFile} to ${title}`,
        go: () =>
          node(store === 'marketplace' ? join('node_modules', '@vscode', 'vsce', 'vsce') : ovsxBin(root), toolArgs, {
            env: { ...plain, [token]: env[token] },
          }),
        again: `By hand, with ${token} set: npx ${tool} ${store === 'marketplace' ? 'publish --packagePath' : 'publish'} ${storeFile}`,
      };
    }),
  ];

  if (dryRun) {
    log('A release would:');
    for (const s of steps) log(`  - ${s.does}`);
    log(passed ? 'Dry run: nothing was published.' : 'Dry run: nothing was published. A release would be refused, see FAIL above.');
    return passed ? 0 : 1;
  }

  const done = [];
  for (const step of steps) {
    if (!step.go) continue;
    if (step.go().status === 0) {
      done.push(step.name);
      continue;
    }
    const open = steps.filter((s) => !done.includes(s.name));
    log(`release: publishing to the ${step.name} failed.`);
    if (!done.length) {
      log(`Nothing else was published. ${step.again}`);
    } else {
      log(`Published: ${done.join(', ')}.`);
      log(`Not published: ${open.map((s) => s.name).join(', ')}.`);
      // A second run would build other bytes under the same version than the ones already published.
      log('Do not run the release again. Finish these steps instead, with the files that are already built:');
      for (const s of open) log(`  - ${s.name}. ${s.again}`);
    }
    return 1;
  }
  log(`Published: ${done.join(', ')}.`);
  if (!useGh) log(`Left to do by hand, the GitHub release: ${byHand}`);
  return 0;
}

function buildFailed(log, file) {
  log(`release: could not build ${file}. Nothing was published.`);
  return 1;
}

/** The script that the installed `ovsx` package runs, relative to the project, else undefined. */
function ovsxBin(root) {
  const folder = join('node_modules', 'ovsx');
  try {
    const { bin } = JSON.parse(readFileSync(join(root, folder, 'package.json'), 'utf8'));
    return join(folder, typeof bin === 'string' ? bin : bin.ovsx);
  } catch {
    return undefined;
  }
}

/**
 * The release/ folder is the whole update site; each deploy replaces it:
 *   claude-reviewer-<version>.vsix          the release, and its .sha256
 *   claude-reviewer-latest.vsix             a stable link for first-time installs
 *   metadata.json                         what the update checker reads (no-cache, so a new release shows at once)
 *   notes.md                              the text of the GitHub release
 *   _headers                              Cloudflare Pages cache and content-type rules
 */
function writeSite(site, pkg, file, bytes, sha256, notes) {
  rmSync(site, { recursive: true, force: true });
  mkdirSync(site, { recursive: true });
  const latest = `${pkg.name}-latest.vsix`;
  writeFileSync(join(site, file), bytes);
  copyFileSync(join(site, file), join(site, latest));
  writeFileSync(join(site, `${file}.sha256`), `${sha256}  ${file}\n`);
  writeFileSync(join(site, 'notes.md'), `${notes}\n`);
  const metadata = {
    name: `${pkg.publisher}.${pkg.name}`,
    version: pkg.version,
    file,
    size: bytes.length,
    sha256,
    minVscode: String(pkg.engines?.vscode ?? '').replace(/^[^\d]*/, ''),
    notes,
    mandatory: false,
    released: new Date().toISOString(),
  };
  writeFileSync(join(site, 'metadata.json'), JSON.stringify(metadata, null, 2) + '\n');
  writeFileSync(
    join(site, '_headers'),
    ['/metadata.json', '  Cache-Control: no-cache', '/*.vsix', '  Content-Type: application/octet-stream', `/${latest}`, '  Cache-Control: no-cache', ''].join('\n'),
  );
}
