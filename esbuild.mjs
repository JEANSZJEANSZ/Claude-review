import * as esbuild from 'esbuild';

const watch = process.argv.includes('--watch');
const common = { bundle: true, platform: 'node', format: 'cjs', target: 'node18', sourcemap: true, logLevel: 'info' };

const configs = [
  { ...common, entryPoints: ['src/extension.ts'], outfile: 'dist/extension.js', external: ['vscode'] },
  { ...common, entryPoints: ['src/hook/hook.ts'], outfile: 'dist/hook.js' },
];

if (watch) {
  for (const c of configs) await (await esbuild.context(c)).watch();
} else {
  for (const c of configs) await esbuild.build(c);
}
