import path from 'node:path';
import * as esbuild from 'esbuild';
import { describe, expect, it } from 'vitest';
import { GRAMMARS, leaveOutGpl, THEMES } from '../../scripts/lib/leaveOut.mjs';
import { LEFT_OUT, languageFor } from '../../src/ui/highlight';

const ROOT = path.resolve(__dirname, '..', '..');

describe('grammars and themes under the GPL', () => {
  it('are not in the highlighter that is packaged', async () => {
    const { metafile } = await esbuild.build({
      absWorkingDir: ROOT, entryPoints: ['src/ui/highlight.ts'], outdir: 'unused', write: false, metafile: true,
      bundle: true, platform: 'node', format: 'cjs', target: 'node18', logLevel: 'silent', plugins: [leaveOutGpl],
    });
    const inputs = Object.entries(Object.values(metafile.outputs)[0].inputs);
    const bytes = (kind: string, name: string) =>
      inputs.filter(([f]) => f.endsWith(`@shikijs/${kind}/dist/${name}.mjs`)).reduce((n, [, i]) => n + i.bytesInOutput, 0);
    for (const name of GRAMMARS) expect(bytes('langs', name), name).toBeLessThan(300);
    for (const name of THEMES) expect(bytes('themes', name), name).toBeLessThan(300);
    expect(bytes('langs', 'python')).toBeGreaterThan(10_000); // the check sees real grammars
  }, 180_000);

  it('are not asked for by the review page', () => {
    expect([...LEFT_OUT].sort()).toEqual([...GRAMMARS].sort());
    for (const file of ['a.ada', 'a.gnuplot', 'a.nginx', 'a.racket']) expect(languageFor(file), file).toBe('');
  });
});
