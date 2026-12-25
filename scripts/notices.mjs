// Writes THIRD-PARTY-NOTICES.md from the packages that are really inside dist/. Run it after a dependency changes.
// It bundles the entry points of esbuild.mjs in memory and reads esbuild's list of what went into each output, so a
// package that is only used to build or test is not listed. Nothing in dist/ is read or written.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import { GRAMMARS, leaveOutGpl, THEMES } from './lib/leaveOut.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LICENCE_FILE = /^(licen[cs]e|notice|copying)(\.|-|$)/i;
const lf = (text) => text.replace(/\r\n/g, '\n').trim();

function entryPoints(root) {
  const config = readFileSync(path.join(root, 'esbuild.mjs'), 'utf8');
  const found = [...config.matchAll(/entryPoints:\s*\['([^']+)'\]/g)].map((m) => m[1]);
  // A build written in another way must not be left out of the notices without a word.
  if (found.length === 0 || found.length !== [...config.matchAll(/outfile:/g)].length) {
    throw new Error('notices: cannot read all entry points from esbuild.mjs');
  }
  return found;
}

export async function bundledPackages(root = ROOT) {
  const result = await esbuild.build({
    absWorkingDir: root,
    entryPoints: entryPoints(root),
    outdir: 'notices-unused',
    write: false,
    metafile: true,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    external: ['vscode'],
    plugins: [leaveOutGpl],
    logLevel: 'silent',
  });
  const folders = new Set();
  for (const output of Object.values(result.metafile.outputs)) {
    for (const [file, { bytesInOutput }] of Object.entries(output.inputs)) {
      // The last node_modules in the path: a package can have its own copy of another one.
      const match = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)/.exec(file);
      if (match && bytesInOutput > 0) folders.add(path.resolve(root, match[1]));
    }
  }
  const packages = new Map();
  for (const folder of folders) {
    const { name, version, license } = JSON.parse(readFileSync(path.join(folder, 'package.json'), 'utf8'));
    const files = readdirSync(folder).filter((f) => LICENCE_FILE.test(f)).sort();
    if (files.length === 0) throw new Error(`notices: ${name} ${version} has no licence file`);
    const texts = files.map((f) => lf(readFileSync(path.join(folder, f), 'utf8')));
    packages.set(`${name} ${version}`, { name, version, license, texts });
  }
  return [...packages.keys()].sort().map((key) => packages.get(key));
}

// The files in licenses/ belong to this version of the Shiki packages (see licenses/README.md).
const SHIKI = '3.23.0';

/** Files in a package that come from other projects. Their notices are kept in licenses/. */
function otherSources(packages) {
  const names = new Set(packages.map((p) => p.name));
  const shiki = ['@shikijs/langs', '@shikijs/themes', '@shikijs/engine-oniguruma'];
  const other = packages.find((p) => shiki.includes(p.name) && p.version !== SHIKI);
  if (other) throw new Error(`notices: licenses/ is for Shiki ${SHIKI}, not ${other.version}; see licenses/README.md`);
  const sections = [];
  if (names.has('@shikijs/langs') || names.has('@shikijs/themes')) {
    sections.push(`## Syntax grammars and color themes

The grammars in \`@shikijs/langs\` and the themes in \`@shikijs/themes\` were written in other projects, and each keeps
the license of its project. Some of these licenses are not MIT. The project and license of each file, with the license
texts:

- [Grammar notices](licenses/tm-grammars-NOTICE.txt)
- [Theme notices](licenses/tm-themes-NOTICE.txt)

These files list everything in the two packages. The parts under the GPL are not in Claude Reviewer: the grammars
${GRAMMARS.join(', ')} and the theme ${THEMES.join(', ')}.`);
  }
  if (names.has('@shikijs/engine-oniguruma')) {
    sections.push(`## vscode-oniguruma and Oniguruma

\`@shikijs/engine-oniguruma\` holds code of [vscode-oniguruma](https://github.com/microsoft/vscode-oniguruma) and the
Oniguruma regular expression library, compiled to WebAssembly.

- [License of vscode-oniguruma](licenses/vscode-oniguruma-LICENSE.txt)
- [Notices of vscode-oniguruma, with the license of Oniguruma](licenses/vscode-oniguruma-NOTICES.txt)`);
  }
  return sections;
}

export function renderNotices(packages) {
  const sections = packages.map(({ name, version, license, texts }) =>
    [`## ${name} ${version}`, `License: ${license}`, ...texts.map((t) => `\`\`\`text\n${t}\n\`\`\``)].join('\n\n'),
  );
  const intro = `# Third-party notices

Claude Reviewer includes code from the projects below. \`scripts/notices.mjs\` writes this file; do not edit it by hand.`;
  return [intro, ...sections, ...otherSources(packages)].join('\n\n') + '\n';
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!existsSync(path.join(ROOT, 'node_modules'))) throw new Error('notices: run npm ci first');
  const packages = await bundledPackages();
  writeFileSync(path.join(ROOT, 'THIRD-PARTY-NOTICES.md'), renderNotices(packages));
  console.log(`THIRD-PARTY-NOTICES.md: ${packages.length} packages`);
}
