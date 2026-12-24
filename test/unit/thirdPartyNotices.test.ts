import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { GRAMMARS, THEMES } from '../../scripts/lib/leaveOut.mjs';

const ROOT = path.resolve(__dirname, '..', '..');
const read = (name: string) => readFileSync(path.join(ROOT, name), 'utf8').replace(/\r\n/g, '\n');

interface Package {
  name: string;
  version: string;
  texts: string[];
}

describe('THIRD-PARTY-NOTICES.md', () => {
  let packages: Package[];
  let render: (p: Package[]) => string;

  beforeAll(async () => {
    const script = await import(pathToFileURL(path.join(ROOT, 'scripts', 'notices.mjs')).href);
    packages = await script.bundledPackages(ROOT);
    render = script.renderNotices;
  }, 180_000); // bundling takes seconds, much more on a busy machine

  it('finds what is bundled, and not what is only used for building', () => {
    const names = packages.map((p) => p.name);
    expect(names).toContain('diff');
    expect(names).toContain('@shikijs/langs');
    expect(names).not.toContain('esbuild');
    expect(names).not.toContain('typescript');
  });

  it('names every bundled package with its licence text', () => {
    const notices = read('THIRD-PARTY-NOTICES.md');
    const missing = packages.filter((p) => !notices.includes(`## ${p.name} ${p.version}`) || !p.texts.every((t) => notices.includes(t)));
    expect(missing.map((p) => p.name), 'run: node scripts/notices.mjs').toEqual([]);
  });

  it('is what the script writes now', () => {
    expect(read('THIRD-PARTY-NOTICES.md'), 'run: node scripts/notices.mjs').toBe(render(packages));
  });
});

describe('licenses/', () => {
  const files = ['tm-grammars-NOTICE.txt', 'tm-themes-NOTICE.txt', 'vscode-oniguruma-LICENSE.txt', 'vscode-oniguruma-NOTICES.txt'];

  it.each([
    ['tm-grammars-NOTICE.txt', GRAMMARS],
    ['tm-themes-NOTICE.txt', THEMES],
  ])('everything under the GPL in %s is left out of the package', (name, leftOut) => {
    const gpl = [...read(`licenses/${name}`).matchAll(/^Files: +(.+)\n(?:License:.*\n)?SPDX: +.*GPL.*$/gm)].flatMap((m) => m[1].split(/,\s*/));
    expect(gpl.map((f) => f.replace(/\.json$/, '')).sort()).toEqual([...leftOut].sort());
  });

  it.each(files)('%s is there, is not empty and is named in the notices', (name) => {
    expect(read(`licenses/${name}`).trim().length).toBeGreaterThan(500);
    expect(read('THIRD-PARTY-NOTICES.md')).toContain(`](licenses/${name})`);
  });
});
