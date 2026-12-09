import { defineConfig } from '@vscode/test-cli';
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Open throwaway copies of the fixture so tests can write .claude/ freely.
const ws = mkdtempSync(join(tmpdir(), 'claude-review-ws-'));
cpSync('test/fixtures/ws', ws, { recursive: true });
// Keep baselines out of the real ~/.claude-review.
const home = mkdtempSync(join(tmpdir(), 'claude-review-home-'));

// Multi-root: a .code-workspace with two folders (adding folders at runtime reloads the host).
const multi = mkdtempSync(join(tmpdir(), 'claude-review-multi-'));
for (const name of ['alpha', 'beta']) {
  mkdirSync(join(multi, name));
  cpSync('test/fixtures/ws', join(multi, name), { recursive: true });
}
const multiFile = join(multi, 'multi.code-workspace');
writeFileSync(multiFile, JSON.stringify({ folders: [{ path: 'alpha' }, { path: 'beta' }] }));
const multiHome = mkdtempSync(join(tmpdir(), 'claude-review-home-'));

// MOCHA_GREP=<text> runs only the matching tests (handy while iterating).
const mocha = { ui: 'tdd', timeout: 20000, ...(process.env.MOCHA_GREP ? { grep: process.env.MOCHA_GREP } : {}) };

export default defineConfig([
  {
    label: 'single-root',
    files: 'out/test/integration/!(multiroot).test.js',
    extensionDevelopmentPath: '.',
    workspaceFolder: ws,
    env: { CLAUDE_REVIEW_HOME: home },
    mocha,
  },
  {
    label: 'multi-root',
    files: 'out/test/integration/multiroot.test.js',
    extensionDevelopmentPath: '.',
    workspaceFolder: multiFile,
    env: { CLAUDE_REVIEW_HOME: multiHome },
    mocha,
  },
]);
