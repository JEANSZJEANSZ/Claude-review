// Publish a packaged release to the Cloudflare Pages site the update checker reads.
//
//   npm run release        deploy claude-review-<version>.vsix and metadata.json
//   npm run release:dry    build the release/ folder, deploy nothing
//
// Needs, once: `npx wrangler login` (the login stays on this machine) and
// `npx wrangler pages project create <project> --production-branch main`.
// Project: CR_PAGES_PROJECT, default "claude-review". The site is https://<project>.pages.dev.
//
// The release/ folder is the whole site; each deploy replaces it:
//   claude-review-<version>.vsix   the release
//   claude-review-latest.vsix      a stable link for first-time installs
//   metadata.json                  what the update checker reads (no-cache, so a new release shows at once)
//   _headers                       Cloudflare Pages cache and content-type rules
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dryRun = process.argv.includes('--dry-run');
const project = process.env.CR_PAGES_PROJECT || 'claude-review';

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
if (pkg.publisher === 'local' && !dryRun) fail('package.json still has "publisher": "local". Set the real publisher first.');
const file = `${pkg.name}-${pkg.version}.vsix`;
const vsix = join(root, file);
if (!existsSync(vsix)) fail(`${file} not found. Run "npm run package" first.`);

const bytes = readFileSync(vsix);
const metadata = {
  name: `${pkg.publisher}.${pkg.name}`,
  version: pkg.version,
  file,
  size: bytes.length,
  sha256: createHash('sha256').update(bytes).digest('hex'),
  minVscode: String(pkg.engines?.vscode ?? '').replace(/^[^\d]*/, ''),
  notes: changelogFor(pkg.version),
  mandatory: false,
  released: new Date().toISOString(),
};
if (!metadata.notes) fail(`CHANGELOG.md has no "## ${pkg.version}" section. Write it before releasing.`);

const site = join(root, 'release');
rmSync(site, { recursive: true, force: true });
mkdirSync(site, { recursive: true });
copyFileSync(vsix, join(site, file));
copyFileSync(vsix, join(site, `${pkg.name}-latest.vsix`));
writeFileSync(join(site, 'metadata.json'), JSON.stringify(metadata, null, 2) + '\n');
writeFileSync(
  join(site, '_headers'),
  ['/metadata.json', '  Cache-Control: no-cache', '/*.vsix', '  Content-Type: application/octet-stream', `/${pkg.name}-latest.vsix`, '  Cache-Control: no-cache', ''].join('\n'),
);

console.log(`Release ${metadata.name} ${metadata.version} to Cloudflare Pages project "${project}"`);
console.log(`  ${file}  ${(metadata.size / 1048576).toFixed(2)} MB  sha256 ${metadata.sha256}`);

const args = ['pages', 'deploy', site, '--project-name', project, '--branch', 'main', '--commit-dirty=true'];
console.log(`  wrangler ${args.join(' ')}`);
if (dryRun) {
  console.log(`Dry run: site built in ${site}, nothing deployed.`);
} else {
  const wrangler = join(root, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
  const r = spawnSync(process.execPath, [wrangler, ...args], { cwd: root, stdio: 'inherit' });
  if (r.status !== 0) fail('Deploy failed. The site still serves the previous release.');
  console.log(`Done: https://${project}.pages.dev/metadata.json`);
}

/** Body of the CHANGELOG.md section "## <version>", trimmed; '' when there is none. */
function changelogFor(version) {
  const text = readFileSync(join(root, 'CHANGELOG.md'), 'utf8').replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  const start = lines.findIndex((l) => l.trim() === `## ${version}`);
  if (start < 0) return '';
  let end = lines.findIndex((l, i) => i > start && l.startsWith('## '));
  if (end < 0) end = lines.length;
  return lines.slice(start + 1, end).join('\n').trim();
}

function fail(message) {
  console.error(`release: ${message}`);
  process.exit(1);
}
