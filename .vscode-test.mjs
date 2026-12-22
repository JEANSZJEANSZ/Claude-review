import { defineConfig } from '@vscode/test-cli';
import { cpSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The real path: on macOS the temp folder (/var/...) is a link to /private/var/..., the path git and file watchers report.
// Not realpathSync.native: it also expands Windows short names (RUNNER~1), and the tests compare with os.tmpdir().
const tmp = realpathSync(tmpdir());

// Open throwaway copies of the fixture so tests can write .claude/ freely.
const ws = mkdtempSync(join(tmp, 'claude-review-ws-'));
cpSync('test/fixtures/ws', ws, { recursive: true });
// Keep baselines out of the real ~/.claude-review.
const home = mkdtempSync(join(tmp, 'claude-review-home-'));

// Multi-root: a .code-workspace with two folders (adding folders at runtime reloads the host).
const multi = mkdtempSync(join(tmp, 'claude-review-multi-'));
for (const name of ['alpha', 'beta']) {
  mkdirSync(join(multi, name));
  cpSync('test/fixtures/ws', join(multi, name), { recursive: true });
}
const multiFile = join(multi, 'multi.code-workspace');
writeFileSync(multiFile, JSON.stringify({ folders: [{ path: 'alpha' }, { path: 'beta' }] }));
const multiHome = mkdtempSync(join(tmp, 'claude-review-home-'));

// MOCHA_GREP=<text> runs only the matching tests (handy while iterating).
// Hosted CI machines are slower and nobody waits at them: a longer limit there.
const mocha = { ui: 'tdd', timeout: process.env.CI ? 120000 : 20000, ...(process.env.MOCHA_GREP ? { grep: process.env.MOCHA_GREP } : {}) };

export default defineConfig([
  {
    label: 'single-root',
    files: 'out/test/integration/!(multiroot*).test.js',
    extensionDevelopmentPath: '.',
    workspaceFolder: ws,
    env: { CLAUDE_REVIEW_HOME: home },
    mocha,
  },
  {
    label: 'multi-root',
    files: 'out/test/integration/multiroot*.test.js',
    extensionDevelopmentPath: '.',
    workspaceFolder: multiFile,
    env: { CLAUDE_REVIEW_HOME: multiHome },
    mocha,
  },
]);
