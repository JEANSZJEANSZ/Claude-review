// Publish a release: to the Cloudflare Pages site the update checker reads, to GitHub, and on request to a store.
//
//   npm run release                                  update site and GitHub release
//   npm run release -- --store marketplace           also the Visual Studio Marketplace (token in VSCE_PAT)
//   npm run release -- --store openvsx               also Open VSX (token in OVSX_PAT)
//   npm run release:dry                              report the checks and build release/, publish nothing
//
// It refuses to publish unless the branch is main, nothing is uncommitted, main on GitHub is this commit and its tests
// passed on Linux, Windows and macOS. It builds the package itself.
//
// Needs, once: `npx wrangler login` (the login stays on this machine) and
// `npx wrangler pages project create <project> --production-branch main`.
// Project: CR_PAGES_PROJECT, default "claude-review". The site is https://<project>.pages.dev.
// The GitHub release needs the `gh` program, logged in; without it the script says what to do by hand.
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runRelease } from './lib/releaseFlow.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

function run(command, args, { env, inherit }) {
  const r = spawnSync(command, args, { cwd: root, env, encoding: 'utf8', stdio: inherit ? 'inherit' : 'pipe' });
  return { status: r.error ? null : r.status, stdout: r.stdout ?? '' };
}

process.exitCode = await runRelease({ root, argv: process.argv.slice(2), env: process.env, run, fetch, log: (line) => console.log(line) });
