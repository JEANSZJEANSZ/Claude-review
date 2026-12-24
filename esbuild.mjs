import * as esbuild from 'esbuild';
import { leaveOutGpl } from './scripts/lib/leaveOut.mjs';

const watch = process.argv.includes('--watch');
const common = { bundle: true, platform: 'node', format: 'cjs', target: 'node18', sourcemap: true, logLevel: 'info' };

const configs = [
  { ...common, entryPoints: ['src/extension.ts'], outfile: 'dist/extension.js', external: ['vscode'] },
  { ...common, entryPoints: ['src/hook/hook.ts'], outfile: 'dist/hook.js' },
  // Entry for vscode:uninstall: plain node, no vscode API.
  { ...common, entryPoints: ['src/uninstall.ts'], outfile: 'dist/uninstall.js' },
  // Syntax highlighting (shiki, ~9 MB) is loaded lazily by the review tab, so activation stays fast.
  { ...common, entryPoints: ['src/ui/highlight.ts'], outfile: 'dist/highlight.js', sourcemap: false, plugins: [leaveOutGpl] },
];

if (watch) {
  for (const c of configs) await (await esbuild.context(c)).watch();
} else {
  for (const c of configs) await esbuild.build(c);
}
